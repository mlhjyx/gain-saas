import { lockFollowupProjection } from '../followup/delivery-projection.js';
import { Injectable, Logger } from '@nestjs/common';
import type { components } from '@gain-saas/engine-client';
import type { Prisma, TaskRun } from '@prisma/client';
import { PrismaService } from '../shared/prisma.service.js';
import { abandoned, acceptanceResponse, bindAdmission, canApplyResumeCheck, canHoldAdmissionConflict, conflictsWithRunBinding, contradictsAcceptance,
  expiredSend, frozenRequest, holdAdmissionConflict, holdExpiredSend, lateCheckClosed, lockRun, lockTask, matchesAdmission, matchOutcome, openReview,
  sameDispatchAttempt, SEND_LEASE_EXPIRED, sendingWithinLease, settleRejection, stopSettledCheck, taskRunStatus } from './discovery-dispatch-state.js';
import { EngineHttp } from './engine-http.js';

const REVIEW_AFTER = 15 * 60_000;
const INITIAL_CHECKS = [0, 5_000, 15_000, 30_000, 60_000];
const logger = new Logger('DiscoveryAdmission');

export function nextCheck(start: Date, count: number, now: Date) {
  const offset = INITIAL_CHECKS[count];
  return new Date(offset === undefined ? now.getTime() + 270_000 + Math.floor(Math.random() * 30_001)
    : Math.max(now.getTime(), start.getTime() + offset));
}

function bindingConflict(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  if (code === 'P2002' || code === 'P2025' || code === 'BINDING_CONFLICT') return true;
  if (!(error instanceof Error)) return false;
  // Prisma may wrap a PostgreSQL RLS collision without a Prisma error code.
  return error.message === 'BINDING_CONFLICT' ||
    ((code === '42501' || /\b42501\b/.test(error.message)) &&
      /row-level security policy/i.test(error.message) && /\bdiscovery_run_link\b/.test(error.message));
}

type DefinitiveObservation = { rejection: unknown } | { receipt: components['schemas']['DiscoveryAdmissionDto'] };
type Observation = DefinitiveObservation | { reason: string };
export type AdmissionAccessCheck = (tx: Prisma.TransactionClient) => Promise<unknown>;

export function admissionWriteFailure(error: unknown) {
  return bindingConflict(error) ? 'BINDING_CONFLICT' : 'LOCAL_WRITE_UNAVAILABLE';
}

export async function observeAdmission(engine: EngineHttp, row: TaskRun): Promise<Observation> {
  let frozen;
  try { frozen = frozenRequest(row); }
  catch { return { reason: 'BINDING_CONFLICT' }; }
  try {
    const managed = !!frozen.body.confirmationId;
    const read = managed ? engine.executionOutcome : engine.executionAdmission;
    if (!read) return { reason: 'LOOKUP_UNAVAILABLE' };
    const result = await read.call(engine, row.workspaceId, frozen.planId,
      frozen.body.attemptId ?? frozen.body.taskRef.taskRunId, row.engineRequestSha256!);
    const data = result.body?.data;
    const noStore = result.headers.get('cache-control')?.split(',').some(v => v.trim().toLowerCase() === 'no-store');
    if (managed && result.status === 200) {
      const outcome = matchOutcome(data, row, frozen);
      if (!outcome || !noStore || 'error' in result.body) return { reason: 'BINDING_CONFLICT' };
      return outcome.receipt ? { receipt: outcome.receipt } : { rejection: data };
    }
    if (result.status === 200 && matchesAdmission(data, row, frozen)) return { receipt: data };
    if (result.status === 404 && result.body?.error?.code === 'NOT_FOUND' && data === undefined && noStore) {
      return { reason: 'NOT_SEEN' };
    }
    if (result.status === 401 || result.status === 403) return { reason: 'AUTH_REJECTED' };
    if (result.status === 409 || result.status === 200) return { reason: 'BINDING_CONFLICT' };
  } catch { /* Network failures leave the original dispatch unresolved. */ }
  return { reason: 'LOOKUP_UNAVAILABLE' };
}

export async function applyAdmissionObservation(prisma: PrismaService, original: TaskRun,
  observation: DefinitiveObservation, { leaseUntil, manual = false, authorize }: {
    leaseUntil?: Date; manual?: boolean; authorize?: AdmissionAccessCheck;
  } = {}) {
  const { workspaceId, id, dispatchVersion } = original;
  return prisma.withWorkspace(workspaceId, async tx => {
    // Purge deletes runs before tasks. Serialize settlement with purge before either row lock.
    await lockFollowupProjection(tx, workspaceId);
    if ('receipt' in observation) await lockTask(tx, workspaceId, original.taskId);
    await lockRun(tx, workspaceId, id);
    await authorize?.(tx);
    const row = await tx.taskRun.findFirst({ where: { workspaceId, id } });
    if (!row || !sameDispatchAttempt(row, original)) return null;
    const current = row.dispatchVersion === dispatchVersion && (!leaseUntil || row.leaseUntil?.getTime() === leaseUntil.getTime());
    const frozen = frozenRequest(row);
    const managed = !!frozen.body.confirmationId;
    // Even a stale response must match this exact request before it can dispute a settled fact.
    const valid = 'receipt' in observation
      ? managed ? matchOutcome(observation.receipt, row, frozen)?.receipt : matchesAdmission(observation.receipt, row, frozen)
      : managed && matchOutcome(observation.rejection, row, frozen)?.rejection;
    if (!valid) return holdAdmissionConflict(tx, row);
    const observed = 'receipt' in observation
      ? { runId: observation.receipt.runId.toLowerCase(), status: taskRunStatus(observation.receipt.status) }
      : { runId: null, status: 'REJECTED' } as const;
    const settled = await stopSettledCheck(tx, row, observed, current);
    if (settled) return settled;
    const acceptance = await acceptanceResponse(tx, row);
    // A candidate event can supersede the query's row version. It does not invalidate
    // contradictory evidence about the same frozen request and dispatch attempt.
    if (canHoldAdmissionConflict(row) && (row.dispatchError === 'BINDING_CONFLICT'
      || (acceptance !== null && ('rejection' in observation || contradictsAcceptance(row, acceptance, observation.receipt))))) {
      return holdAdmissionConflict(tx, row, { prior: acceptance || undefined, observed });
    }
    const expired = !managed && acceptance === null && expiredSend(row, new Date());
    if (expired || row.dispatchError === SEND_LEASE_EXPIRED || !current || (manual && !await canApplyResumeCheck(tx, row))) {
      // A stale read cannot settle this attempt, but it may contradict a completion
      // that arrived while the POST response was unavailable.
      if (!canHoldAdmissionConflict(row)) return null;
      const conflict = 'rejection' in observation
        ? !!(row.candidateRunId || row.candidateEventId)
        : await conflictsWithRunBinding(tx, row, observation.receipt.runId.toLowerCase(), managed);
      if (conflict) return holdAdmissionConflict(tx, row, { observed });
      return expired ? holdExpiredSend(tx, row) : null;
    }
    if ('receipt' in observation) return bindAdmission(tx, row, observation.receipt, true);
    if (!await settleRejection(tx, row, observation.rejection)) return holdAdmissionConflict(tx, row, { observed });
    return tx.taskRun.findFirstOrThrow({ where: { workspaceId, id } });
  });
}

@Injectable()
export class DiscoveryDispatchWorker {
  constructor(private readonly prisma: PrismaService, private readonly engine: EngineHttp) {}

  async drain() {
    const spaces = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.app_ops_list_workspaces() WHERE NOT (status = 'ARCHIVED' AND status_note IS NOT DISTINCT FROM 'PURGED') ORDER BY id`;
    for (const { id } of spaces) {
      const now = new Date();
      const due = await this.prisma.withWorkspace(id, tx => tx.taskRun.findMany({
        where: { workspaceId: id, AND: [
          { OR: [{ dispatchError: null }, { dispatchError: { not: SEND_LEASE_EXPIRED } }] },
          { OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] },
          { OR: [{ nextCheckAt: { lte: now } }, { dispatchState: 'VERIFYING', verifySince: { lte: new Date(now.getTime() - REVIEW_AFTER) } }] },
        ] },
        orderBy: [{ nextCheckAt: 'asc' }, { id: 'asc' }], take: 8,
      }));
      await Promise.all(due.map(row => this.check(row).catch(() => logger.warn('寻源核对未写回，租期结束后重新读取'))));
    }
  }

  private async check(original: TaskRun) {
    if (original.dispatchState === 'REJECTED' || original.dispatchError === SEND_LEASE_EXPIRED) return;
    const { workspaceId, id } = original;
    const now = new Date();
    if (sendingWithinLease(original, now)) return;
    const until = new Date(now.getTime() + 15_000);
    const start = original.dispatchState === 'DISPATCHING'
      ? original.leaseUntil ?? now
      : original.verifySince ?? original.nextCheckAt ?? now;
    // Upgrade at 15 minutes even when the next allowed engine read is later.
    if (original.dispatchState === 'VERIFYING' && now.getTime() - start.getTime() >= REVIEW_AFTER) {
      await this.prisma.withWorkspace(workspaceId, async tx => {
        const moved = await tx.taskRun.updateMany({ where: { id, workspaceId, dispatchState: 'VERIFYING',
          dispatchVersion: original.dispatchVersion }, data: { dispatchState: 'REVIEW', dispatchVersion: { increment: 1 } } });
        if (moved.count) await openReview(tx, original, original.dispatchError ?? 'LOOKUP_UNAVAILABLE', true);
      });
      return;
    }
    const claimed = await this.prisma.withWorkspace(workspaceId, async tx => {
      const where = { id, workspaceId, dispatchVersion: original.dispatchVersion, nextCheckAt: { lte: now },
        OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] };
      if (original.dispatchState === 'DISPATCHING') {
        await lockFollowupProjection(tx, workspaceId);
        await lockRun(tx, workspaceId, id);
        const row = await tx.taskRun.findFirst({ where });
        if (!row || !expiredSend(row, now)) return false;
        const acceptance = await acceptanceResponse(tx, row);
        if (row.dispatchError === 'BINDING_CONFLICT' || acceptance === false) {
          await holdAdmissionConflict(tx, row);
          return false;
        }
        // A signed managed dispatch cannot be admitted after the send lease.
        // Read its original outcome even when the synchronous response was lost.
        if (acceptance === null && !frozenRequest(row).body.confirmationId) {
          await holdExpiredSend(tx, row);
          return false;
        }
      }
      const moved = await tx.taskRun.updateMany({ where, data: {
        dispatchVersion: { increment: 1 }, leaseUntil: until, verifySince: start,
        ...(original.dispatchState === 'DISPATCHING' ? { dispatchState: 'VERIFYING' } : {}),
      } });
      return moved.count > 0;
    });
    if (!claimed) return;
    const claimVersion = original.dispatchVersion + 1;
    const observation = original.dispatchError === 'BINDING_CONFLICT' && canHoldAdmissionConflict(original)
      ? { reason: 'BINDING_CONFLICT' }
      : await observeAdmission(this.engine, original);
    let reason: string;
    if ('reason' in observation) {
      reason = observation.reason;
    } else {
      try {
        await applyAdmissionObservation(this.prisma, { ...original, dispatchVersion: claimVersion }, observation, { leaseUntil: until });
        return;
      } catch (error) {
        // An RLS-hidden conflicting link can surface only as a write failure. Roll back before recording it.
        reason = admissionWriteFailure(error);
      }
    }
    await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockFollowupProjection(tx, workspaceId);
      await lockRun(tx, workspaceId, id);
      const row = await tx.taskRun.findFirst({ where: { workspaceId, id } });
      if (!row || !sameDispatchAttempt(row, original)) return;
      const current = row.dispatchVersion === claimVersion && row.leaseUntil?.getTime() === until.getTime();
      if (!current && reason !== 'BINDING_CONFLICT') return;
      if (await stopSettledCheck(tx, row, reason === 'BINDING_CONFLICT' ? false : undefined, current)) return;
      const pending = canHoldAdmissionConflict(row);
      const held = pending && (reason === 'BINDING_CONFLICT' || row.dispatchError === 'BINDING_CONFLICT');
      const acceptance = current && !held ? await acceptanceResponse(tx, row) : null;
      if (acceptance !== null) {
        if (contradictsAcceptance(row, acceptance)) reason = 'BINDING_CONFLICT';
        else if (reason === 'NOT_SEEN') reason = 'LOOKUP_UNAVAILABLE';
      }
      if (held || (pending && reason === 'BINDING_CONFLICT')) {
        if (row.dispatchError !== 'BINDING_CONFLICT') logger.error('寻源受理核对告警 BINDING_CONFLICT ' + id);
        await holdAdmissionConflict(tx, row);
        return;
      }
      if (!current || row.dispatchError === SEND_LEASE_EXPIRED) return;
      const at = new Date();
      const unseen = reason === 'NOT_SEEN';
      const alert = reason === 'AUTH_REJECTED' || reason === 'BINDING_CONFLICT';
      const acceptanceConflict = acceptance !== null && reason === 'BINDING_CONFLICT';
      const review = acceptanceConflict || row.dispatchState === 'REVIEW' || at.getTime() - start.getTime() >= REVIEW_AFTER;
      const settled = row.dispatchState === 'CONFIRMED' || abandoned(row.dispatchState);
      if (alert && row.dispatchError !== reason) logger.error('寻源受理核对告警 ' + reason + ' ' + id);
      if (!settled && (alert || review)) {
        const existing = await tx.dispatchReview.findFirst({ where: { workspaceId, taskRunId: id, closedAt: null } });
        if (!existing || !unseen || (review && !existing.reviewSince)) await openReview(tx, row, reason, review && !existing?.reviewSince);
      }
      const stop = acceptanceConflict || await lateCheckClosed(tx, row, at, reason);
      await tx.taskRun.update({ where: { id, workspaceId, dispatchVersion: row.dispatchVersion }, data: {
        dispatchState: settled ? row.dispatchState : review ? 'REVIEW' : 'VERIFYING',
        dispatchError: reason, checkCount: { increment: 1 }, misses: unseen ? { increment: 1 } : 0,
        nextCheckAt: stop ? null : nextCheck(start, row.checkCount + 1, at), leaseUntil: null, dispatchVersion: { increment: 1 },
      } });
    });
  }
}
