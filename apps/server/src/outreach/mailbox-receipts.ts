import { applyDecorators } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { OutreachTenant } from './outreach-consent.service.js';
import { sanitizeMailboxRow } from './outreach-pii.constants.js';
import { mailboxProgress } from './sent-settings.js';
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

type EnterpriseAction = 'created' | 'updated' | 'credentials_updated' | 'sent_sync' | 'sent_repair' | 'deleted';

export type MailboxOperator = OutreachTenant & {
  readonly mailboxRequest?: { workspaceId: string; scope: string; key: string };
};

// Preserve the existing workspace-scoped request key. Switching it to an
// actor-scoped key would execute old requests again after the upgrade.
export function enterpriseOperator(req: Request): MailboxOperator {
  const actor = req.tenant!;
  const header = req.headers?.['idempotency-key'];
  const key = Array.isArray(header) ? header[0] : header;
  if (!actor.mailboxOwnership || !key) return actor;
  const suffix = Object.keys(req.params ?? {})
    .sort()
    .map((name) => '/' + req.params[name])
    .join('');
  const scope = `${req.method.toUpperCase()} ${req.baseUrl ?? ''}${req.route.path}${suffix}`;
  return { ...actor, mailboxRequest: { workspaceId: actor.workspaceId, scope, key } };
}

// Bind the actual lease, never the client-provided key, to the same
// transaction as the change. A later reuse after expiry has a different ID.
export async function enterpriseReceiptDetail(
  tx: Prisma.TransactionClient,
  actor: MailboxOperator,
): Promise<Prisma.InputJsonObject> {
  if (!actor.mailboxRequest) return {};
  const claim = await tx.idempotencyRecord.findUnique({
    where: { workspaceId_scope_key: actor.mailboxRequest, responseStatus: 0, expiresAt: { gt: new Date() } },
    select: { id: true },
  });
  if (!claim) throw mailboxChanged();
  return { receiptId: claim.id };
}

export function EnterpriseMailboxReceipt(action: EnterpriseAction) {
  return CheckStoredResponse(async (tx, req, body) => {
    const actor = req.tenant;
    if (!actor || actor.role !== 'admin' || actor.identityOnly) throw mailboxDenied();
    const { workspaceId } = actor;
    const parsed = response.safeParse(body);
    if (!parsed.success) throw mailboxChanged();
    const { id, kind, deleted } = parsed.data.data;
    const audit = { workspaceId, realm: 'tenant', target: id, action: 'outreach.mailbox.' + action };
    if (!actor.mailboxOwnership) {
      // There may be no classified mailboxes left when the switch is off.
      // Old unclassified responses keep their original workspace semantics.
      if (
        kind ||
        (deleted &&
          (await tx.auditLog.findFirst({
            where: {
              ...audit,
              OR: ['shared', 'assigned'].map((type) => ({ detail: { path: ['kind'], equals: type } })),
            },
            select: { id: true },
          })))
      )
        throw mailboxDenied();
      return;
    }
    const { mailboxRequest } = enterpriseOperator(req);
    if (!mailboxRequest) throw mailboxChanged();
    const claim = await tx.idempotencyRecord.findUnique({
      where: { workspaceId_scope_key: mailboxRequest, responseStatus: { gt: 0 }, expiresAt: { gt: new Date() } },
      select: { id: true, createdAt: true },
    });
    if (!claim) throw mailboxChanged();
    const { deadline } = await requireMailboxActor(tx, actor, claim.createdAt, true);
    const performed = await tx.auditLog.findFirst({
      where: { ...audit, actorId: actor.userId, detail: { path: ['receiptId'], equals: claim.id } },
      select: { id: true },
    });
    verifyMailboxDeadline(deadline);
    if (!performed) throw mailboxDenied();
    if (action === 'deleted') {
      if (!deleted) throw mailboxChanged();
      return;
    }
    const box = await lockManagedMailbox(tx, workspaceId, id, deadline);
    if (box.kind !== 'shared' && box.kind !== 'assigned') throw mailboxDenied();
    const current = {
      ...sanitizeMailboxRow(box),
      ...(action === 'sent_sync' || action === 'sent_repair' ? mailboxProgress(box) : {}),
    };
    // Prisma stores timestamps as ISO strings in the JSON receipt. Compare the
    // original wire view, including settings that do not bump ownershipVersion.
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify({ data: current })), JSON.parse(JSON.stringify(body))))
      throw mailboxChanged();
  });
}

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
