import { retiredAdmission } from './registration.service.js';
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Req, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { AdminGuard } from './admin.guard.js';
import { hasOtherAvailableAdmin, lockMembershipActor } from './available-admin.js';
import { TenantGuard } from './tenant.guard.js';
import { RealtimeEventsService } from './realtime-events.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 成员列表与管理员角色维护。旧邀请和申请接口只返回退役提示。 */
@Controller('api/members')
@UseGuards(TenantGuard)
export class MembersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeEventsService,
  ) {}

  @Get()
  async list(@Req() req: Request) {
    const tenant = req.tenant!;
    return this.prisma.withWorkspace(tenant.workspaceId, async tx => {
      const memberships = await tx.membership.findMany({
        where: { workspaceId: tenant.workspaceId, status: 'active' },
        include: { user: { select: { email: true } } },
        orderBy: { createdAt: 'asc' },
      });
      const canChangeRoles = tenant.role === 'admin' &&
        !await tx.enterprise.findFirst({ where: { workspaceId: tenant.workspaceId }, select: { id: true } });
      return {
        data: {
          members: memberships.map((m) => ({ id: m.id, ...(m.userId === tenant.userId && { userId: m.userId }), email: m.user.email, role: m.role, joinedAt: m.createdAt })),
          invitations: [],
          canChangeRoles,
        },
      };
    });
  }

  @Get('join-requests')
  requests() {
    return retiredAdmission();
  }

  @Post(['join-requests/:id/approve', 'join-requests/:id/reject', 'invite'])
  retiredWrite() {
    return retiredAdmission();
  }

  @Patch(':membershipId')
  @UseGuards(AdminGuard)
  async changeRole(@Param('membershipId') membershipId: string, @Body() body: { role?: string }, @Req() req: Request) {
    const tenant = req.tenant!;
    if (body.role !== 'admin' && body.role !== 'member') {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '角色必须是 admin 或 member' } });
    }
    if (!UUID_RE.test(membershipId)) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '成员不存在' } });
    }
    const targetRole = body.role;
    const { updated, revokedSessions } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockMembershipActor(tx, tenant.workspaceId, tenant.userId, true);
      // Established enterprises manage positions through the employee lifecycle.
      // Only legacy workspaces without an enterprise record retain this operation.
      if (await tx.enterprise.findFirst({ where: { workspaceId: tenant.workspaceId }, select: { id: true } })) {
        return retiredAdmission();
      }
      // The actor may have lost this session while waiting for the membership lock.
      const [session] = await tx.$queryRaw<{ valid: boolean }[]>`
        SELECT true AS valid FROM public.session WHERE jti=${tenant.jti} AND realm='tenant'
          AND subject_type='user' AND subject_id=${tenant.userId} AND revoked_at IS NULL
          AND (workspace_id=${tenant.workspaceId}::uuid OR workspace_id IS NULL)
          AND expires_at>(clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`;
      if (!session) {
        throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '会话已过期，请重新登录' } });
      }
      const membership = await tx.membership.findFirst({
        where: { id: membershipId, workspaceId: tenant.workspaceId, status: 'active' },
      });
      if (!membership) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '成员不存在' } });
      }
      if (membership.role === targetRole) return { updated: membership, revokedSessions: null };
      if (membership.role === 'admin' && targetRole === 'member') {
        if (!(await hasOtherAvailableAdmin(tx, tenant.workspaceId, membership.id))) {
          throw new ConflictException({ error: { code: 'LAST_ADMIN', message: '工作空间至少需要一名管理员' } });
        }
      }
      const updated = await tx.membership.update({ where: { id: membership.id }, data: { role: targetRole } });
      const revokedSessions = await tx.session.updateManyAndReturn({
        where: {
          realm: 'tenant',
          subjectType: 'user',
          subjectId: { equals: membership.userId, mode: 'insensitive' },
          revokedAt: null,
          OR: [{ workspaceId: tenant.workspaceId }, { workspaceId: null }],
        },
        data: { revokedAt: new Date() },
        select: { jti: true },
      });
      await tx.auditLog.create({
        data: {
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action: 'members.change_role',
          target: membership.id,
          detail: { role: targetRole, previousRole: membership.role, revokedSessions: revokedSessions.length },
        },
      });
      return { updated, revokedSessions };
    });
    if (revokedSessions) {
      this.realtime.disconnectWorkspaceAccess(tenant.workspaceId, updated.userId);
      this.realtime.disconnectSessions(revokedSessions);
    }
    return { data: { id: updated.id, role: updated.role } };
  }

  @Delete(':membershipId')
  @UseGuards(AdminGuard)
  async remove() {
    return retiredAdmission();
  }
}
