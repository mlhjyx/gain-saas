import { Logger } from '@nestjs/common';

type Job = 'reconciliation' | 'metrics' | 'health' | 'bounce-writeback' | 'sender'
  | 'outcome-dispatch' | 'workspace-suppression' | 'event-consumer'
  | 'discovery-dispatch' | 'discovery-protection' | 'inbox-expiry' | 'planner-recovery' | 'idempotency-expiry';

const logger = new Logger('ScheduledJob');

// Count only workspace operations that reached a known outcome, even if a later one throws.
export class WorkspaceProgress {
  workspaces?: number;
  private succeeded = 0;
  lastSuccessAt?: string;

  recordSuccess() {
    this.succeeded++;
    this.lastSuccessAt = new Date().toISOString();
  }

  skipped = 0;
  discrepancies = 0;

  summary() {
    if (this.workspaces === undefined) return {};
    return {
      workspaces: this.workspaces, succeeded: this.succeeded, skipped: this.skipped,
      ...(this.discrepancies ? { failing: this.discrepancies } : {}),
      pending: this.workspaces - this.succeeded - this.discrepancies,
    };
  }
}

type Failure = { at: string; reason: string };
export function observeJob<T>(job: Job, run: (progress: WorkspaceProgress) => Promise<T>, everyAttempt = false) {
  let running = false;
  let failures = 0;
  let nextWarning = 0;
  let lastFailure: Failure | undefined;
  let lastBusinessSuccessAt: string | undefined;
  return async (): Promise<void> => {
    if (running) return;
    running = true;
    const attemptedAt = new Date().toISOString();
    if (everyAttempt) logger.log(JSON.stringify({ job, attemptedAt, state: 'started' }));
    const progress = new WorkspaceProgress();
    try {
      const result = await run(progress);
      if (everyAttempt || failures) {
        const fields = counts(result);
        const now = new Date().toISOString();
        if (progress.lastSuccessAt) lastBusinessSuccessAt = progress.lastSuccessAt;
        if ((job === 'bounce-writeback' && fields.done) || (job === 'inbox-expiry' && fields.expired)
          || (job === 'planner-recovery' && fields.disposed)) lastBusinessSuccessAt = now;
        if (progress.discrepancies) lastFailure = { at: now, reason: 'reconciliation_difference' };
        else if (job === 'bounce-writeback' && fields.failed) lastFailure = { at: now, reason: 'writeback_failed' };
        logger.log(JSON.stringify({ job, attemptedAt, state: 'returned', previousFailures: failures,
          ...fields, ...progress.summary(), lastBusinessSuccessAt, lastFailure }));
      }
      failures = 0;
    } catch (error) {
      failures++;
      const now = Date.now();
      const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timeout'
        : error instanceof Error && error.name === 'AbortError' ? 'aborted' : 'exception';
      lastFailure = { at: new Date(now).toISOString(), reason };
      if (progress.lastSuccessAt) lastBusinessSuccessAt = progress.lastSuccessAt;
      if (now >= nextWarning) {
        nextWarning = now + 60_000;
        logger.warn(JSON.stringify({ job, attemptedAt, state: 'failed', reason, failures,
          ...progress.summary(), lastBusinessSuccessAt, lastFailure }));
      }
    } finally {
      running = false;
    }
  };
}

function counts(result: unknown): Record<string, number> {
  const fields: Record<string, number> = {};
  if (result && typeof result === 'object') {
    for (const key of ['workspaces', 'failing', 'snapshots', 'opened', 'done', 'failed', 'skipped', 'expired', 'disposed',
      'registered', 'unverified']) {
      const value = (result as Record<string, unknown>)[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) fields[key] = value;
    }
  }
  return fields;
}
