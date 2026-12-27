import { Prisma } from '@prisma/client';
import type { EngineHttp } from '../bff/engine-http.js';
import { isStrictDiscoveryWorkspace, type AppConfig } from '../config/configuration.js';
import type { IdempotencyService } from '../shared/idempotency.service.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { recoveryConfigured } from '../shared/recovery-hold.js';
import { employeeDiscoveryEvidenceReady } from './employee-discovery-authority.js';
import { protectionActor, protectionRegistered, reconcileDiscoveryProtection } from './employee-discovery-protection.js';

const pageSize = 128;
const attemptsPerWorkspace = 8;
const spacesPerTick = 8;
type Candidate = { taskRunId: string; requestId: string | null };

// The ordinary dispatcher owns the attempt, lease, late-admission window and
// GET /outcome. A committed binding (including LATE_ACCEPTED) can appear long
// after this page was scanned or after dispatch_next_check_at became null.
async function page(db: PrismaService, workspaceId: string, after?: string) {
  return db.withWorkspace(workspaceId, async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    if (!await employeeDiscoveryEvidenceReady(tx, workspaceId, 'history')) throw new Error('EVIDENCE_UNAVAILABLE');
    // Limit the source rows first. Even a page with no matching suspension
    // has a last key, so inactive history cannot pin the scan to its first page.
    return tx.$queryRaw<Candidate[]>`
      WITH allocations AS MATERIALIZED (
        SELECT workspace_id, task_run_id, membership_id, pause_count
        FROM public.employee_discovery_run
        WHERE workspace_id=${workspaceId}::uuid AND workspace_id=public.current_workspace_id()
          ${after ? Prisma.sql`AND task_run_id>${after}::uuid` : Prisma.empty}
        ORDER BY task_run_id LIMIT ${pageSize}
      )
      SELECT e.task_run_id AS "taskRunId",
        CASE WHEN r.engine_run_id IS NOT NULL AND op.request_id IS NOT NULL
          AND NOT EXISTS (SELECT FROM public.audit_log a
            WHERE a.workspace_id=e.workspace_id AND a.realm='service' AND a.actor_id=${protectionActor}
              AND a.action=${protectionRegistered} AND a.target=e.task_run_id::text)
          THEN op.request_id END AS "requestId"
      FROM allocations e
      LEFT JOIN public.employee_operation op ON op.workspace_id=e.workspace_id AND op.membership_id=e.membership_id
        AND op.action='pause' AND op.pause_ordinal=e.pause_count+1 AND op.discovery_authority_after IS NOT NULL
      LEFT JOIN public.task_run r ON r.workspace_id=e.workspace_id AND r.id=e.task_run_id
        AND r.trigger='manual' AND r.dispatch_state IN ('CONFIRMED','LATE_ACCEPTED')
      ORDER BY e.task_run_id`;
  }, { requireTopLevel: true, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export class EmployeeDiscoveryReconciliation {
  // Hints only. Restart from the beginning after a crash, and wrap even if a
  // row failed. The original allocation and audit facts carry across instances.
  private readonly after = new Map<string, string>();
  private nextSpace = 0;

  constructor(
    private readonly db: PrismaService,
    private readonly hashes: IdempotencyService,
    private readonly engine: Pick<EngineHttp, 'employeeDiscoveryProtection'>,
    private readonly config: AppConfig,
  ) {}

  async drain() {
    const result = { workspaces: 0, registered: 0, unverified: 0, failed: 0 };
    if (this.config.EMPLOYEE_DISCOVERY_PROTECTION_ENABLED !== true || recoveryConfigured()) return result;
    const spaces = [...new Set(this.config.EMPLOYEE_DISCOVERY_PROTECTION_WORKSPACES ?? [])]
      .filter(id => isStrictDiscoveryWorkspace(this.config, id));
    for (let i = 0; i < Math.min(spacesPerTick, spaces.length); i++) {
      if (recoveryConfigured()) break;
      const workspaceId = spaces[this.nextSpace % spaces.length];
      this.nextSpace = (this.nextSpace + 1) % spaces.length;
      result.workspaces++;
      let rows: Candidate[];
      try {
        rows = await page(this.db, workspaceId, this.after.get(workspaceId));
      } catch {
        result.failed++;
        continue;
      }
      let attempts = 0;
      for (const { taskRunId, requestId } of rows) {
        if (recoveryConfigured()) return result;
        this.after.set(workspaceId, taskRunId);
        if (!requestId) continue;
        try {
          const observation = await reconcileDiscoveryProtection(this.db, this.hashes, this.engine,
            { workspaceId, requestId, taskRunId });
          if (observation.state === 'REGISTERED') result.registered++;
          else result.unverified++;
        } catch {
          result.failed++;
        }
        if (++attempts === attemptsPerWorkspace) break;
      }
      if (!rows.length || (rows.length < pageSize && this.after.get(workspaceId) === rows.at(-1)?.taskRunId)) {
        this.after.delete(workspaceId);
      }
    }
    return result;
  }
}
