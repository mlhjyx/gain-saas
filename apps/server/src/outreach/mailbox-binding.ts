import { ConflictException, NotFoundException } from '@nestjs/common';
import type { OutreachBatch, OutreachMailbox, Prisma } from '@prisma/client';
import { personalAuthorityCurrent } from '../tenant/personal-authority.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import {
  mailboxChanged,
  mailboxDenied,
  mailboxUseScope,
  mayUseMailbox,
  ownerContinuous,
  requireMailboxActor,
  requireMailboxRuntime,
  verifyMailboxDeadline,
} from './mailbox-ownership.js';

type Tx = Prisma.TransactionClient;

/** An approval remains a decision by its approver. These fields identify the
 * person using the mailbox, independently of the approving or executing actor. */
export type MailboxBinding = {
  workspaceId: string;
  mailboxId: string;
  mailboxUserId: string;
  mailboxMembershipId: string;
  mailboxOwnershipVersion: number;
  mailboxBoundAt: Date;
};

export type StoredMailboxBinding = { [K in keyof MailboxBinding]?: MailboxBinding[K] | null };
export const bindingFields = {
  workspaceId: true,
  mailboxId: true,
  mailboxUserId: true,
  mailboxMembershipId: true,
  mailboxOwnershipVersion: true,
  mailboxBoundAt: true,
} as const;

export function readMailboxBinding(row: StoredMailboxBinding): MailboxBinding | null {
  const { workspaceId, mailboxId, mailboxUserId, mailboxMembershipId, mailboxOwnershipVersion, mailboxBoundAt } =
    row;
  if (
    !workspaceId ||
    !mailboxId ||
    !mailboxUserId ||
    !mailboxMembershipId ||
    !mailboxOwnershipVersion ||
    !Number.isSafeInteger(mailboxOwnershipVersion) ||
    mailboxOwnershipVersion < 1 ||
    !(mailboxBoundAt instanceof Date) ||
    !Number.isFinite(mailboxBoundAt.getTime())
  )
    return null;
  return { workspaceId, mailboxId, mailboxUserId, mailboxMembershipId, mailboxOwnershipVersion, mailboxBoundAt };
}

export function sameMailboxBinding(left: MailboxBinding, right: MailboxBinding | null): boolean {
  return (
    !!right &&
    left.workspaceId === right.workspaceId &&
    left.mailboxId === right.mailboxId &&
    left.mailboxUserId === right.mailboxUserId &&
    left.mailboxMembershipId === right.mailboxMembershipId &&
    left.mailboxOwnershipVersion === right.mailboxOwnershipVersion &&
    left.mailboxBoundAt.getTime() === right.mailboxBoundAt.getTime()
  );
}

// Keep the previous default ordering, restricted to usable accounts. An
// explicit choice never degrades to the default or to the environment sender.
export async function chooseMailbox(
  tx: Tx,
  actor: OutreachTenant,
  preferred?: string | null,
  issuedAt = new Date(),
  requireSmtp = true,
) {
  if (actor.identityOnly) throw mailboxDenied();
  const { member, deadline } = await requireMailboxActor(tx, actor, issuedAt);
  const candidates = await tx.outreachMailbox.findMany({
    where: {
      workspaceId: actor.workspaceId,
      ...mailboxUseScope(member),
      ...(preferred ? { id: preferred } : {}),
      ...(requireSmtp ? { smtpHost: { not: null }, credentialsCiphertext: { not: null } } : {}),
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  for (const row of candidates) {
    if ((requireSmtp && (!row.smtpHost || !row.credentialsCiphertext)) || !(await ownerContinuous(tx, row)))
      continue;
    const box = await requireMailboxRuntime(tx, actor.workspaceId, row.id, row.ownershipVersion, false, member);
    verifyMailboxDeadline(deadline);
    return { box, member, deadline };
  }
  verifyMailboxDeadline(deadline);
  if (preferred) throw mailboxChanged();
  return null;
}

// Internal to a single request. Never accept a preflight decision from the client.
export type PreflightMailboxes = Map<string | null, { id: string; version: number }>;

/** Called in the existing submission/confirmation transaction, after any
 * split. Mutating batch state and persisting these values must be atomic. */
export async function bindMailbox(
  tx: Tx,
  actor: OutreachTenant,
  preferred: string | null | undefined,
  issuedAt: Date,
  preflight?: ReadonlyMap<string | null, { id: string; version: number }>,
) {
  const checked = preflight?.get(preferred ?? null);
  if (preflight && !checked) throw mailboxChanged();
  // Once inspected, use the exact mailbox even for an implicit default.
  const selected = await chooseMailbox(tx, actor, checked?.id ?? preferred, issuedAt);
  if (
    !selected ||
    (checked && (selected.box.id !== checked.id || selected.box.ownershipVersion !== checked.version))
  )
    throw mailboxChanged();
  return {
    mailboxId: selected.box.id,
    mailboxUserId: actor.userId,
    mailboxMembershipId: selected.member.id,
    mailboxOwnershipVersion: selected.box.ownershipVersion,
    mailboxBoundAt: issuedAt,
    mailboxAutoSelected: preferred == null,
  };
}

/** Only the original explicit choice belongs to a draft. Execution rights
 * always expire when that draft leaves its approval cycle. */
export function releaseMailboxBinding(batch: Pick<OutreachBatch, 'mailboxBoundAt' | 'mailboxAutoSelected'>) {
  if (!batch.mailboxBoundAt) return {};
  return {
    ...(batch.mailboxAutoSelected ? { mailboxId: null } : {}),
    mailboxUserId: null,
    mailboxMembershipId: null,
    mailboxOwnershipVersion: null,
    mailboxBoundAt: null,
    mailboxAutoSelected: false,
  };
}

/** A worker never inherits a human session. Its existing sender appointment
 * is checked separately, in addition to the original user's continuous right. */
export async function requireBoundMailbox(
  tx: Tx,
  workspaceId: string,
  binding: MailboxBinding | null,
  lockForWrite = false,
): Promise<OutreachMailbox> {
  if (!binding || binding.workspaceId !== workspaceId) throw mailboxChanged();
  const { mailboxUserId: userId, mailboxMembershipId: id, mailboxBoundAt: at } = binding;
  if (!(await personalAuthorityCurrent(tx, workspaceId, userId, at))) throw mailboxChanged();
  const owner = await tx.membership.findFirst({
    where: { workspaceId, id, userId, status: 'active' },
    select: { id: true, userId: true },
  });
  if (!owner) throw mailboxChanged();
  const row = await requireMailboxRuntime(
    tx,
    workspaceId,
    binding.mailboxId,
    binding.mailboxOwnershipVersion,
    lockForWrite,
    owner,
  );
  if (!row.ownershipSince || row.ownershipSince > at) throw mailboxChanged();
  return row;
}

export type PreflightBatch = Pick<OutreachBatch, 'id' | 'status' | 'mailboxId'>;

/** The reviewer can check readiness without inheriting access to the sender's
 * mailbox. Only the server's current submission binds a non-draft order. */
export async function preflightBoundMailbox(
  tx: Tx,
  viewer: OutreachTenant,
  order: PreflightBatch,
  preferred: string | null,
  now: Date,
) {
  if (viewer.identityOnly || !order.mailboxId || order.mailboxId !== preferred || order.status === 'DRAFT')
    throw mailboxChanged();
  const { workspaceId } = viewer;
  const { member, deadline } = await requireMailboxActor(tx, viewer, now);
  const current = await tx.outreachBatch.findFirst({
    where: { workspaceId, id: order.id, status: order.status, mailboxId: order.mailboxId },
    select: {
      ...bindingFields,
      submittedAt: true,
      contentHash: true,
      approvals: {
        where: { workspaceId, retryOfSendId: null, state: { in: ['PENDING', 'APPROVED'] } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 1,
        select: { requestedBy: true, contentHash: true },
      },
    },
  });
  const binding = current && readMailboxBinding(current);
  if (
    !current ||
    !binding ||
    current.submittedAt?.getTime() !== binding.mailboxBoundAt.getTime() ||
    current.approvals[0]?.requestedBy !== binding.mailboxUserId ||
    !current.contentHash ||
    current.approvals[0].contentHash !== current.contentHash
  )
    throw mailboxChanged();
  const box = await requireBoundMailbox(tx, workspaceId, binding);
  verifyMailboxDeadline(deadline);
  if (!box.smtpHost || !box.credentialsCiphertext) throw mailboxChanged();
  return { box, reveal: mayUseMailbox(box, member) };
}

// Do not turn an infrastructure error into a permanent business rejection.
export async function currentBoundMailbox(
  tx: Tx,
  workspaceId: string,
  binding: MailboxBinding | null,
  lockForWrite = false,
) {
  try {
    return await requireBoundMailbox(tx, workspaceId, binding, lockForWrite);
  } catch (error) {
    if (error instanceof ConflictException || error instanceof NotFoundException) return null;
    throw error;
  }
}

export async function currentBatchMailbox(
  tx: Tx,
  workspaceId: string,
  batchId: string,
  expected: MailboxBinding | null,
  observed?: StoredMailboxBinding,
) {
  if (!expected || expected.workspaceId !== workspaceId) return null;
  const row =
    observed ?? (await tx.outreachBatch.findFirst({ where: { workspaceId, id: batchId }, select: bindingFields }));
  if (!row || !sameMailboxBinding(expected, readMailboxBinding(row))) return null;
  return currentBoundMailbox(tx, workspaceId, expected);
}
