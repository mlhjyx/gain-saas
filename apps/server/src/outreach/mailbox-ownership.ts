import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { type OutreachMailbox, Prisma } from '@prisma/client';
import type { AppConfig } from '../config/configuration.js';
import { personalAuthorityCurrent, personalSessionDeadline } from '../tenant/personal-authority.js';
import type { OutreachTenant } from './outreach-consent.service.js';

export const mailboxKinds = ['shared', 'assigned', 'personal'] as const;
export type MailboxKind = (typeof mailboxKinds)[number];
type Tx = Prisma.TransactionClient;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const unavailable = () =>
  new NotFoundException({ error: { code: 'OUTREACH_MAILBOX_NOT_FOUND', message: '发件信箱不存在' } });
export const mailboxChanged = () =>
  new ConflictException({
    error: { code: 'OUTREACH_MAILBOX_CHANGED', message: '邮箱状态或归属已变化，请刷新后再操作' },
  });
export const mailboxDenied = () =>
  new ForbiddenException({ error: { code: 'OUTREACH_MAILBOX_ACCESS_DENIED', message: '无权操作此邮箱连接' } });

// The default remains off. One explicit setting selects the same contract for
// management, sender and inbound processes. It grants no sending capability.
export function mailboxOwnershipEnabled(config?: AppConfig): boolean {
  return config?.OUTREACH_MAILBOX_OWNERSHIP_ENABLED === true;
}

export function verifyMailboxDeadline(deadline: number) {
  if (!Number.isFinite(deadline) || deadline <= Date.now()) throw mailboxDenied();
}

export async function requireMailboxActor(tx: Tx, tenant: OutreachTenant, issuedAt: Date, admin = false) {
  if (tenant.senderActor || (admin && (tenant.role !== 'admin' || tenant.identityOnly))) throw mailboxDenied();
  const deadline = await personalSessionDeadline(tx, { ...tenant, exp: tenant.initialExp ?? tenant.exp }, issuedAt);
  if (!deadline) throw mailboxDenied();
  const member = await tx.membership.findUnique({
    where: { userId_workspaceId: { userId: tenant.userId, workspaceId: tenant.workspaceId } },
    select: { id: true, userId: true, status: true, role: true },
  });
  if (!member || member.status !== 'active' || member.role !== tenant.role) throw mailboxDenied();
  verifyMailboxDeadline(deadline);
  return { member, deadline };
}

export async function assignmentMember(tx: Tx, workspaceId: string, id: string, issuedAt: Date) {
  if (!uuid.test(id)) throw mailboxDenied();
  const member = await tx.membership.findFirst({
    where: { workspaceId, id, status: 'active' },
    select: { id: true, userId: true },
  });
  if (!member || !(await personalAuthorityCurrent(tx, workspaceId, member.userId, issuedAt))) throw mailboxDenied();
  const current = await tx.membership.findFirst({
    where: { workspaceId, id: member.id, userId: member.userId, status: 'active' },
    select: { id: true },
  });
  if (!current) throw mailboxDenied();
  return member;
}

export async function lockManagedMailbox(
  tx: Tx,
  workspaceId: string,
  id: string,
  deadline: number,
): Promise<OutreachMailbox> {
  if (!uuid.test(id)) throw unavailable();
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM public.outreach_mailbox
    WHERE workspace_id=${workspaceId}::uuid AND id=${id}::uuid FOR UPDATE`;
  verifyMailboxDeadline(deadline);
  if (rows.length !== 1) throw unavailable();
  const row = await tx.outreachMailbox.findFirst({ where: { workspaceId, id } });
  if (!row) throw unavailable();
  return row;
}

export function ownsPersonalMailbox(mailbox: OutreachMailbox, member: { id: string; userId: string }): boolean {
  return mailbox.kind === 'personal' && mailbox.membershipId === member.id && mailbox.ownerUserId === member.userId;
}

export async function requireMailboxManager(
  tx: Tx,
  tenant: OutreachTenant,
  id: string,
  input: {
    personal: boolean;
    issuedAt: Date;
    expectedVersion?: number;
    connectionTest?: boolean;
    activating?: boolean;
  },
): Promise<OutreachMailbox> {
  const { member, deadline } = await requireMailboxActor(tx, tenant, input.issuedAt, !input.personal);
  const isManaged = (row: OutreachMailbox) =>
    input.personal ? ownsPersonalMailbox(row, member) : row.kind === 'shared' || row.kind === 'assigned';
  let observedVersion = input.expectedVersion;
  if (input.connectionTest || input.activating) {
    // Rebinding a paused mailbox is permitted. Authenticating with its old
    // credentials also requires continuous authority from the binding date.
    if (!uuid.test(id)) throw unavailable();
    const candidate = await tx.outreachMailbox.findFirst({ where: { workspaceId: tenant.workspaceId, id } });
    if (!candidate || !isManaged(candidate)) throw unavailable();
    if (input.expectedVersion !== undefined && candidate.ownershipVersion !== input.expectedVersion)
      throw mailboxChanged();
    if (input.connectionTest) {
      const active = await requireMailboxRuntime(tx, tenant.workspaceId, id, candidate.ownershipVersion, true);
      verifyMailboxDeadline(deadline);
      return active;
    }
    // The actor already has authority over this connection. Check the
    // assignee before the mailbox lock, using the same order as suspension.
    if (candidate.managementPaused || candidate.state === 'RETIRED') throw mailboxDenied();
    if (!(await ownerContinuous(tx, candidate))) throw mailboxChanged();
    observedVersion = candidate.ownershipVersion;
  }
  const row = await lockManagedMailbox(tx, tenant.workspaceId, id, deadline);
  if (!isManaged(row)) throw unavailable();
  if (row.state === 'RETIRED' || row.managementPaused) throw mailboxDenied();
  if (observedVersion !== undefined && observedVersion !== row.ownershipVersion) throw mailboxChanged();
  verifyMailboxDeadline(deadline);
  return row;
}

export async function ownerContinuous(tx: Tx, row: Pick<OutreachMailbox,
  'kind'|'membershipId'|'ownerUserId'|'ownershipSince'|'workspaceId'>) {
  if (row.kind === 'shared') return true;
  if (
    (row.kind !== 'assigned' && row.kind !== 'personal') ||
    !row.membershipId ||
    !row.ownerUserId ||
    !row.ownershipSince
  )
    return false;
  if (!(await personalAuthorityCurrent(tx, row.workspaceId, row.ownerUserId, row.ownershipSince))) return false;
  return Boolean(
    await tx.membership.findFirst({
      where: { workspaceId: row.workspaceId, id: row.membershipId, userId: row.ownerUserId, status: 'active' },
      select: { id: true },
    }),
  );
}

// A worker rechecks the original person before locking the asset, in the same
// order as membership suspension. Do not take an employee lock after the mailbox.
export async function requireMailboxRuntime(
  tx: Tx,
  workspaceId: string,
  id: string,
  expectedVersion?: number,
  lockForWrite = false,
): Promise<OutreachMailbox> {
  if (!uuid.test(id)) throw unavailable();
  const first = await tx.outreachMailbox.findFirst({ where: { workspaceId, id } });
  if (
    !first ||
    first.state !== 'ACTIVE' ||
    !first.kind ||
    first.managementPaused ||
    (expectedVersion !== undefined && first.ownershipVersion !== expectedVersion) ||
    !(await ownerContinuous(tx, first))
  )
    throw mailboxChanged();
  const locked = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM public.outreach_mailbox WHERE workspace_id=${workspaceId}::uuid
    AND id=${id}::uuid AND ownership_version=${first.ownershipVersion} AND state='ACTIVE' AND NOT management_paused ${lockForWrite ? Prisma.sql`FOR NO KEY UPDATE` : Prisma.sql`FOR SHARE`}`;
  if (locked.length !== 1) throw mailboxChanged();
  const row = await tx.outreachMailbox.findFirst({ where: { workspaceId, id } });
  if (
    !row ||
    row.ownershipVersion !== first.ownershipVersion ||
    row.kind !== first.kind ||
    row.ownerUserId !== first.ownerUserId ||
    row.membershipId !== first.membershipId ||
    row.address !== first.address
  )
    throw mailboxChanged();
  return row;
}

export function mailboxUseScope(member: { id: string; userId: string }): Prisma.OutreachMailboxWhereInput {
  return {
    state: 'ACTIVE',
    managementPaused: false,
    OR: [
      { kind: 'shared' },
      { kind: { in: ['assigned', 'personal'] }, membershipId: member.id, ownerUserId: member.userId },
    ],
  };
}
