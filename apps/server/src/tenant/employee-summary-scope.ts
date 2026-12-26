import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { AppConfig } from '../config/configuration.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { CustomerReadError, customerRequestExpiry, employeeReadPrincipal, freshCustomerRead } from './employee-customer-access.js';
import { sharedRead, type SharedRead } from './employee-shared-reads.js';
import { rejectSharing } from './employee-sharing-access.js';
import type { TenantRequestContext } from './tenant.guard.js';

type Tx = Prisma.TransactionClient;
type Snapshot = {
  tx: Tx;
  membershipId: string;
  position: string | null;
  shared?: SharedRead;
};

// A summary grants neither project edits nor downstream actions. Re-resolve
// the original session and the whole visible set after the audit, in a fresh
// transaction, so a stalled request cannot return a pre-transfer page.
export async function readEmployeeSummary<T>(
  db: PrismaService, config: AppConfig, who: TenantRequestContext,
  action: 'project.read' | 'followup.read', project: (scope: Snapshot) => Promise<T>,
) {
  const { workspaceId } = who;
  if (!who.identityOnly || !who.onboardingCompleted) rejectSharing('COMPANY_ACCESS_PENDING');
  const expire = customerRequestExpiry(who) * 1000;
  const requestId = randomUUID();
  const read = async (tx: Tx, audit: boolean) => {
    const actor = await employeeReadPrincipal(tx, who);
    const { membershipId, position } = actor;
    if (audit) {
      await tx.auditLog.create({ data: {
        realm: 'tenant', workspaceId, actorId: who.userId, target: membershipId,
        action: 'employee.summary.read', detail: { requestId, action, membershipId },
      }, select: { id: true } });
    }
    const shared = await sharedRead(tx, config, workspaceId, membershipId, action,
      () => rejectSharing('EMPLOYEE_SHARING_UNAVAILABLE'));
    const data = await project({ tx, membershipId, position, shared });
    return {
      data, revision: shared?.revision, actor: actor.continuity, session: actor.sessionRef,
      deadline: Math.min(expire, actor.deadline.getTime()), until: shared?.deadline ?? Infinity,
    };
  };
  const check = (view: Awaited<ReturnType<typeof read>>) => {
    if (!(view.deadline > Date.now())) rejectSharing('AUTH_REQUIRED');
    if (!(view.until > Date.now())) rejectSharing('EMPLOYEE_SHARING_DENIED');
  };
  try {
    const first = await db.withWorkspace(workspaceId, tx => read(tx, false), freshCustomerRead);
    check(first);
    const final = await db.withWorkspace(workspaceId, async tx => {
      const last = await read(tx, true);
      check(first);
      check(last);
      if (first.session !== last.session) rejectSharing('AUTH_REQUIRED');
      if (first.revision !== last.revision || first.actor !== last.actor ||
          !isDeepStrictEqual(first.data, last.data)) rejectSharing('SHARING_CHANGED');
      return last;
    }, freshCustomerRead);
    check(first);
    check(final);
    return { data: final.data };
  } catch (error) {
    if (error instanceof CustomerReadError && error.reason === 'CUSTOMER_ACTION_DENIED')
      rejectSharing('EMPLOYEE_SHARING_DENIED');
    if (error instanceof HttpException) throw error;
    rejectSharing('EMPLOYEE_SHARING_UNAVAILABLE');
  }
}
