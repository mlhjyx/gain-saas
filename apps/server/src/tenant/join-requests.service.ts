import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { lockMembershipActor } from './available-admin.js';
import { lockFirstEmployment } from './employment.js';
import { Prisma } from '@prisma/client';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';

const REQUEST_LIFETIME_MS = 14 * 24 * 60 * 60 * 1000;
const QUEUE_FULL_NOTICE_COOLDOWN_MS = 6 * 60 * 60 * 1000;
export const JOIN_NOTIFICATION = 'WorkspaceJoinRequestSubmitted';
export const JOIN_QUEUE_FULL_NOTIFICATION = 'WorkspaceJoinQueueFull';
type Tx = Prisma.TransactionClient;

async function lockQueue(tx: Tx, workspaceId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('workspace-join-requests'), hashtext(${workspaceId.toLowerCase()}))`;
}

// Only new registration accounts can own a pending request. Hold the user row
// through the cross-workspace check so concurrent membership FK inserts serialize.
async function closePending(tx: Tx, workspaceId: string, status: 'REJECTED' | 'EXPIRED', filter: Prisma.WorkspaceJoinRequestWhereInput) {
  const rows = await tx.workspaceJoinRequest.updateManyAndReturn({
    where: { ...filter, workspaceId, status: 'PENDING' }, data: { status },
    select: { id: true, applicantId: true },
  });
  const ids = rows.flatMap(row => row.applicantId ? [row.applicantId] : []);
  if (ids.length) {
    const applicants = Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`));
    await tx.$queryRaw`SELECT id FROM public.users WHERE id IN (${applicants}) ORDER BY id FOR UPDATE`;
    await tx.$executeRaw`DELETE FROM public.users WHERE id IN (${applicants})
      AND public.app_join_applicant_can_delete(id)`;
    // ON DELETE SET NULL covers deleted users. Detach retained accounts after the
    // deletion guard has checked their request, so closed requests leave login.
    await tx.workspaceJoinRequest.updateMany({
      where: { workspaceId, status, applicantId: { in: ids } }, data: { applicantId: null },
    });
  }
  return rows;
}

export async function purgeJoinRequests(tx: Tx, workspaceId: string) {
  await lockQueue(tx, workspaceId);
  await closePending(tx, workspaceId, 'REJECTED', {});
  return tx.workspaceJoinRequest.deleteMany({ where: { workspaceId } });
}

@Injectable()
export class JoinRequestsService {
  constructor(private readonly prisma: PrismaService, @Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private async expire(tx: Tx, workspaceId: string, filter: Prisma.WorkspaceJoinRequestWhereInput = {}) {
    const rows = await closePending(tx, workspaceId, 'EXPIRED', { ...filter, expiresAt: { lte: new Date() } });
    if (rows.length) {
      await tx.auditLog.createMany({ data: rows.map(({ id }) => ({
        realm: 'tenant', actorId: 'system', workspaceId, action: 'members.join_request.expire', target: id,
      })) });
    }
    return rows;
  }

  // Register has already selected the target and holds the registration transaction.
  async submit(tx: Tx, workspaceId: string, email: string, passwordHash: string, companyName: string) {
    await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
    // Serialize with workspace deactivation/purge before locking the queue.
    const active = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.workspace WHERE id = ${workspaceId}::uuid AND status = 'ACTIVE' FOR SHARE`;
    if (!active.length) return;
    await lockQueue(tx, workspaceId);
    await this.expire(tx, workspaceId);
    const pending = await tx.workspaceJoinRequest.count({ where: { workspaceId, status: 'PENDING' } });
    if (pending >= this.config.JOIN_REQUEST_PENDING_LIMIT) {
      // S-207：排队满上限时通知空间管理员并记录审计（6 小时去重），避免静默丢成员申请。
      const cutoff = new Date(Date.now() - QUEUE_FULL_NOTICE_COOLDOWN_MS);
      const recentNotice = await tx.notification.findFirst({
        where: { workspaceId, type: JOIN_QUEUE_FULL_NOTIFICATION, createdAt: { gte: cutoff } },
        select: { id: true },
      });
      if (!recentNotice) {
        const admins = await tx.membership.findMany({
          where: { workspaceId, status: 'active', role: 'admin', user: { status: 'active' } },
          select: { userId: true },
        });
        if (admins.length) {
          await tx.notification.createMany({
            data: admins.map(({ userId }) => ({
              workspaceId,
              userId,
              type: JOIN_QUEUE_FULL_NOTIFICATION,
              refId: workspaceId,
              title: `空间加入申请排队已满 ${this.config.JOIN_REQUEST_PENDING_LIMIT} 条，新申请未能入队，请尽快到成员管理处理`,
              titleEn: `The workspace join request queue reached its ${this.config.JOIN_REQUEST_PENDING_LIMIT}-request limit. Review pending requests in Members.`,
            })),
          });
        }
      }
      await tx.auditLog.create({
        data: {
          realm: 'tenant',
          actorId: 'system',
          workspaceId,
          action: 'members.join_request.queue_full',
          target: workspaceId,
          detail: { pending, limit: this.config.JOIN_REQUEST_PENDING_LIMIT },
        },
      });
      return;
    }
    const user = await tx.user.create({ data: { email, passwordHash }, select: { id: true } });
    const request = await tx.workspaceJoinRequest.create({
      data: { workspaceId, applicantId: user.id, companyName, expiresAt: new Date(Date.now() + REQUEST_LIFETIME_MS) },
      select: { id: true },
    });
    const admins = await tx.membership.findMany({ where: { workspaceId, status: 'active', role: 'admin' }, select: { userId: true } });
    await tx.notification.createMany({ data: admins.map(({ userId }) => ({
      workspaceId, userId, type: JOIN_NOTIFICATION, refId: request.id,
      title: '有新的加入申请，请到成员管理查看', titleEn: 'A new join request is waiting in Members.',
    })) });
    await tx.auditLog.create({ data: {
      realm: 'tenant', actorId: user.id, workspaceId, action: 'members.join_request.submit', target: request.id,
    } });
  }

  async applicantStatus(userId: string) {
    const [row] = await this.prisma.$queryRaw<Array<{ workspace_id: string | null }>>`
      SELECT public.app_join_request_workspace(${userId}::uuid) AS workspace_id`;
    if (!row?.workspace_id) return null;
    const workspaceId = row.workspace_id;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await lockQueue(tx, workspaceId);
      // A concurrent approval, invitation or suspension may have won while we
      // waited for the queue. Never expire or detach a protected identity on login.
      const [account] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM public.users WHERE id = ${userId}::uuid AND status = 'active' FOR UPDATE`;
      if (!account) return null;
      const [check] = await tx.$queryRaw<Array<{ allowed: boolean }>>`
        SELECT public.app_legacy_first_employment(${userId}::uuid) AS allowed`;
      if (!check?.allowed) return null;
      const expired = await this.expire(tx, workspaceId, { applicantId: userId });
      if (expired.length) return 'EXPIRED';
      const request = await tx.workspaceJoinRequest.findUnique({ where: { applicantId: userId }, select: { status: true } });
      return request?.status ?? null;
    });
  }

  async list(workspaceId: string) {
    return this.prisma.withWorkspace(workspaceId, async tx => {
      await lockQueue(tx, workspaceId);
      await this.expire(tx, workspaceId);
      const rows = await tx.workspaceJoinRequest.findMany({
        where: { workspaceId, status: 'PENDING' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { id: true, companyName: true, createdAt: true, applicant: { select: { email: true } } },
      });
      return rows.flatMap(({ applicant, ...request }) => applicant ? [{ ...request, email: applicant.email }] : []);
    });
  }

  async decide(workspaceId: string, actorId: string, id: string, approve: boolean) {
    const completed = await this.prisma.withWorkspace(workspaceId, async tx => {
      await lockMembershipActor(tx, workspaceId, actorId, true);
      await lockQueue(tx, workspaceId);
      await this.expire(tx, workspaceId, { id });
      const request = await tx.workspaceJoinRequest.findFirst({
        where: { id, workspaceId, status: 'PENDING' }, select: { applicantId: true },
      });
      if (!request?.applicantId) return false;
      if (approve) {
        // Never reactivate a removed employee, pending activation or suspended
        // account through a legacy application.
        await lockFirstEmployment(tx, request.applicantId);
        if ((await this.expire(tx, workspaceId, { id })).length) return false;
        await tx.membership.create({ data: { workspaceId, userId: request.applicantId, role: 'member' } });
        await tx.workspaceJoinRequest.update({ where: { id }, data: { status: 'APPROVED' } });
      } else {
        await closePending(tx, workspaceId, 'REJECTED', { id });
      }
      await tx.auditLog.create({ data: {
        realm: 'tenant', actorId, workspaceId, action: approve ? 'members.join_request.approve' : 'members.join_request.reject', target: id,
      } });
      return true;
    });
    // Commit expiry and cleanup before reporting an already-closed request.
    if (!completed) throw new NotFoundException({ error: { code: 'JOIN_REQUEST_UNAVAILABLE', message: '没有可处理的加入申请' } });
  }
}
