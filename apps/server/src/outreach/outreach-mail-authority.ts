import type { OutreachBatchApproval, OutreachDraft, Prisma } from '@prisma/client';
import { requireServiceActor, type FollowupServiceActor } from '../followup/service-principals.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { personalAuthorityCurrent, personalSessionCurrent } from '../tenant/personal-authority.js';

// Approval and confirmation are actions by people. Neither the sending worker,
// the creator of the draft nor a mailbox address can stand in for those people.
export async function mailAuthorityCurrent(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  approval: Pick<OutreachBatchApproval, 'decidedBy' | 'decidedAt' | 'retryOfSendId' | 'purpose'>,
  draft: Pick<OutreachDraft, 'approvedBy' | 'approvedAt'>,
  confirmation?: { userId: string | undefined; queuedAt: Date | null },
): Promise<boolean> {
  const { decidedBy, decidedAt, retryOfSendId } = approval;
  if (!decidedBy || !decidedAt || approval.purpose !== (confirmation ? 'MANUAL_REPLY' : 'ORDINARY')) return false;
  // A NOT_SENT retry receives its own approval. Its draft keeps the historical
  // approval fields, so only a first attempt must match those fields exactly.
  if (confirmation && retryOfSendId) return false;
  if (!retryOfSendId && (draft.approvedBy !== decidedBy ||
    draft.approvedAt?.getTime() !== decidedAt.getTime())) return false;
  if (!(await personalAuthorityCurrent(tx, workspaceId, decidedBy, decidedAt, true))) return false;
  if (!confirmation) return true;
  const { userId, queuedAt } = confirmation;
  if (!userId || !queuedAt || queuedAt < decidedAt) return false;
  if (userId === decidedBy && queuedAt.getTime() === decidedAt.getTime()) return true;
  return personalAuthorityCurrent(tx, workspaceId, userId, queuedAt, true);
}

// A send is authorized by the original approval AND its actual executor.
// Keep the start of this invocation across all drafts and SMTP round trips.
export type MailExecution = { startedAt: Date; serviceRevision?: string };

export async function senderRevision(tx: Prisma.TransactionClient, actor: FollowupServiceActor<'outreach_send'>) {
  return requireServiceActor(tx, actor, 'outreach_send');
}

export async function mailExecutorCurrent(
  tx: Prisma.TransactionClient, tenant: OutreachTenant, execution: MailExecution,
): Promise<boolean> {
  const { workspaceId, userId, senderActor } = tenant;
  if (senderActor) {
    return senderActor.workspaceId === workspaceId && senderActor.principalId === userId &&
      execution.serviceRevision === await senderRevision(tx, senderActor);
  }
  return !execution.serviceRevision && tenant.role === 'admin' &&
    personalSessionCurrent(tx, tenant, execution.startedAt);
}
