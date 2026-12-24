import { ForbiddenException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../shared/prisma.service.js';
import { followupUuid } from './delivery-projection.js';

export type FollowupJobCode =
  | 'imap_ingest' | 'followup_scheduler' | 'outcome_dispatch' | 'outreach_send'
  | 'outreach_metrics' | 'outreach_reconciliation' | 'outreach_health' | 'outreach_bounce_writeback';

export interface FollowupServiceActor<Job extends FollowupJobCode = FollowupJobCode> {
  readonly kind: 'service';
  readonly principalId: string;
  readonly workspaceId: string;
  readonly jobCode: Job;
  readonly attemptId: string;
}

export function rejectServiceActor(): never {
  throw new ForbiddenException({ error: {
    code: 'FOLLOWUP_SERVICE_PRINCIPAL_REQUIRED',
    message: '当前工作空间没有可用的后台任务身份',
  } });
}

@Injectable()
export class FollowupServicePrincipals {
  // Only the trusted worker boundary resolves actors. There is no HTTP constructor.
  constructor(private readonly prisma: PrismaService) {}

  async resolve<Job extends FollowupJobCode>(workspaceId: string, jobCode: Job): Promise<FollowupServiceActor<Job> | null> {
    const id = followupUuid(workspaceId);
    if (!id) return null;
    const [principal] = await this.prisma.withWorkspace(id, tx =>
      tx.$queryRaw<Array<{ id: string | null }>>`SELECT public.app_followup_service_principal(${jobCode}) AS id`);
    if (!principal?.id) return null;
    return Object.freeze({ kind: 'service', principalId: principal.id, workspaceId: id, jobCode, attemptId: randomUUID() });
  }
}

export async function serviceActorIdentity(
  tx: Prisma.TransactionClient, actor: FollowupServiceActor, jobCode: FollowupJobCode,
) {
  if (actor?.kind !== 'service' || actor.jobCode !== jobCode ||
      !followupUuid(actor.workspaceId) || !followupUuid(actor.principalId) ||
      !followupUuid(actor.attemptId)) rejectServiceActor();
  // Bind the row version in the same statement that authorizes this actor.
  // A subsequent READ COMMITTED snapshot may already see a re-enabled row.
  const [principal] = await tx.$queryRaw<Array<{ id: string; revision: string; authorityVersion: string }>>`
    SELECT p.id, p.xmin::text AS revision, COALESCE(p.authority_version, p.id) AS "authorityVersion"
    FROM public.followup_service_principal p
    JOIN public.workspace w ON w.id = p.workspace_id
    WHERE p.workspace_id = ${actor.workspaceId}::uuid AND p.id = ${actor.principalId}::uuid
      AND p.job_code = ${jobCode} AND p.enabled AND w.status = 'ACTIVE'
      AND w.status_note IS DISTINCT FROM 'PURGED'
      AND NOT EXISTS (SELECT 1 FROM public.workspace_purge_receipt r WHERE r.workspace_id = w.id)
    FOR SHARE OF w
  `;
  if (!principal?.revision) rejectServiceActor();
  return principal;
}

export async function requireServiceActor(
  tx: Prisma.TransactionClient, actor: FollowupServiceActor, jobCode: FollowupJobCode,
) {
  return (await serviceActorIdentity(tx, actor, jobCode)).revision;
}

type AuditDetail = Record<string, string | number | boolean | null>;

export async function recordServiceAudit(
  tx: Prisma.TransactionClient, actor: FollowupServiceActor,
  action: string, target: string, reason: string, detail: AuditDetail = {},
) {
  await tx.auditLog.create({
    data: {
      realm: 'service', actorId: actor.principalId, workspaceId: actor.workspaceId, action, target,
      detail: { ...detail, jobCode: actor.jobCode, attemptId: actor.attemptId, reason },
    },
  });
}
