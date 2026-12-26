import { Prisma } from '@prisma/client';
import type { AppConfig } from '../config/configuration.js';
import { employeeSharingSchemaReady } from '../shared/employee-sharing-schema.js';
import { employeeSharingEnabled } from './employee-sharing-access.js';

type Tx = Prisma.TransactionClient;
export type SharedAction = 'task.read' | 'run.read' | 'customer.read' | 'project.read' | 'followup.read';
export type SharedRead = { source: Prisma.Sql; revision: string; deadline: number };

// Keep the set in the database. Only a version and the earliest expiry cross
// the boundary. The version covers every contributing grant, not just this page.
function snapshot() {
  return Prisma.sql`
    SELECT encode(sha256(convert_to(jsonb_agg(jsonb_build_array(
        grant_id,resource_id,owner_id,revision,scope,extract(epoch FROM valid_from),
        extract(epoch FROM expires_at),extract(epoch FROM history_from)
      ) ORDER BY grant_id)::text,'UTF8')),'hex') AS revision,
      min(expires_at) AS expires
    FROM shared`;
}

export async function sharedRead(
  tx: Tx, config: AppConfig | undefined, workspaceId: string, membershipId: string,
  action: SharedAction, unavailable: () => never,
): Promise<SharedRead | undefined> {
  if (!config || !employeeSharingEnabled(config, workspaceId)) return;
  if (!(await employeeSharingSchemaReady(tx))) unavailable();
  // For run.read the database also checks the exact parent task grant and its
  // current responsibility. A grant for another action never enters this set.
  const source = Prisma.sql`
    SELECT grant_id,resource_id,owner_id,revision,scope,valid_from,expires_at,history_from
    FROM public.app_employee_visible_shares(${membershipId}::uuid)
    WHERE action=${action} AND valid_from<=statement_timestamp() AND expires_at>statement_timestamp()
      AND public.current_workspace_id()=${workspaceId}::uuid`;
  const [state] = await tx.$queryRaw<Array<{ revision: string | null; expires: Date | null }>>`
    WITH shared AS MATERIALIZED (${source}) ${snapshot()}`;
  if (!state) unavailable();
  if (state.revision === null && state.expires === null) return;
  if (!state.revision || !state.expires || !Number.isFinite(state.expires.getTime())) unavailable();
  return { source, revision: state.revision, deadline: state.expires.getTime() };
}

// A change after the first query must never allow a new resource under an
// old decision, even if the owner changed back or page counts did not change.
export function currentShares(read: SharedRead) {
  return Prisma.sql`
    WITH shared AS MATERIALIZED (${read.source}), state AS (${snapshot()})
    SELECT resource_id,owner_id,min(coalesce(history_from,valid_from)) AS since
    FROM shared WHERE (SELECT revision FROM state)=${read.revision}
    GROUP BY resource_id,owner_id`;
}
