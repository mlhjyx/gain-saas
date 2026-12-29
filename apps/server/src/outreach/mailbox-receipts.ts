import { applyDecorators } from '@nestjs/common';
import { z } from 'zod';
import { CheckStoredResponse, IdempotencyPerActor } from '../shared/idempotency.interceptor.js';
import {
  lockManagedMailbox,
  mailboxChanged,
  mailboxDenied,
  ownsPersonalMailbox,
  requireMailboxActor,
  verifyMailboxDeadline,
} from './mailbox-ownership.js';

const response = z.object({
  data: z.object({
    id: z.uuid(),
    deleted: z.boolean().optional(),
    ownershipVersion: z.int().positive().optional(),
    state: z.string().optional(),
    kind: z.string().optional(),
    membershipId: z.uuid().nullable().optional(),
    managementPaused: z.boolean().optional(),
    displayName: z.string().optional(),
    timezone: z.string().optional(),
  }),
});

type Action = 'personal' | 'delete-personal' | 'assignment' | 'hold';

// A repeated request may return its original outcome, never a new grant.
// The existing interceptor runs this check on first delivery and every replay.
export function MailboxReceipt(action: Action) {
  return applyDecorators(
    IdempotencyPerActor(),
    CheckStoredResponse(async (tx, req, body) => {
      const actor = req.tenant;
      if (!actor?.mailboxOwnership) throw mailboxDenied();
      const { workspaceId } = actor;
      const admin = action === 'assignment' || action === 'hold';
      const { member, deadline } = await requireMailboxActor(tx, actor, new Date(), admin);
      const parsed = response.safeParse(body);
      if (!parsed.success) throw mailboxChanged();
      const value = parsed.data.data;
      if (action === 'delete-personal') {
        // Deletion has no live mailbox to lock. The receipt contains only
        // its identifier and the irreversible fact recorded for this member.
        const removed = await tx.auditLog.findFirst({
          where: {
            realm: 'tenant',
            workspaceId,
            actorId: actor.userId,
            action: 'outreach.mailbox.deleted',
            target: value.id,
            detail: { path: ['membershipId'], equals: member.id },
          },
          select: { id: true },
        });
        verifyMailboxDeadline(deadline);
        if (!value.deleted || !removed) throw mailboxChanged();
        return;
      }
      const box = await lockManagedMailbox(tx, workspaceId, value.id, deadline);
      if (action === 'personal' && (!ownsPersonalMailbox(box, member) || box.managementPaused))
        throw mailboxDenied();
      if (action === 'hold' && box.kind !== 'personal') throw mailboxDenied();
      if (action === 'assignment' && box.kind !== 'shared' && box.kind !== 'assigned') throw mailboxDenied();
      if (
        box.state !== value.state ||
        box.ownershipVersion !== value.ownershipVersion ||
        box.membershipId !== value.membershipId ||
        box.managementPaused !== value.managementPaused ||
        (action !== 'hold' &&
          (box.kind !== value.kind || box.displayName !== value.displayName || box.timezone !== value.timezone))
      )
        throw mailboxChanged();
    }),
  );
}
