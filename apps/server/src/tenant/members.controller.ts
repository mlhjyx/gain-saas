import { retiredAdmission } from './registration.service.js';
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { AdminGuard } from './admin.guard.js';
import { assertNotEnterpriseOwner, hasOtherAvailableAdmin, lockMembershipActor } from './available-admin.js';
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
    const memberships = await this.prisma.withWorkspace(tenant.workspaceId, tx =>
      tx.membership.findMany({
        where: { workspaceId: tenant.workspaceId, status: 'active' },
        include: { user: { select: { email: true } } },
        orderBy: { createdAt: 'asc' },
      }),
    );
    return {
      data: {
        members: memberships.map((m) => ({ id: m.id, email: m.user.email, role: m.role, joinedAt: m.createdAt })),
        invitations: [],
      },
    };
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
    const updated = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockMembershipActor(tx, tenant.workspaceId, tenant.userId, true);
      const membership = await tx.membership.findFirst({
        where: { id: membershipId, workspaceId: tenant.workspaceId, status: 'active' },
      });
      if (!membership) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '成员不存在' } });
      }
      if (targetRole === 'member') await assertNotEnterpriseOwner(tx, tenant.workspaceId, membership.id);
      if (membership.role === 'admin' && targetRole === 'member') {
        if (!(await hasOtherAvailableAdmin(tx, tenant.workspaceId, membership.id))) {
          throw new ConflictException({ error: { code: 'LAST_ADMIN', message: '工作空间至少需要一名管理员' } });
        }
      }
      const next = await tx.membership.update({ where: { id: membershipId }, data: { role: targetRole } });
      await tx.auditLog.create({
        data: {
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action: 'members.change_role',
          target: membershipId,
          detail: { role: targetRole },
        },
      });
      return next;
    });
    return { data: { id: updated.id, role: updated.role } };
  }

  @Delete(':membershipId')
  @UseGuards(AdminGuard)
  async remove(@Param('membershipId') membershipId: string, @Req() req: Request) {
    const tenant = req.tenant!;
    if (!UUID_RE.test(membershipId)) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '成员不存在' } });
    }
    const { userId, revokedSessions } = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockMembershipActor(tx, tenant.workspaceId, tenant.userId, true);
      const membership = await tx.membership.findFirst({
        where: { id: membershipId, workspaceId: tenant.workspaceId, status: 'active' },
      });
      if (!membership) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '成员不存在' } });
      }
      if (membership.userId === tenant.userId.toLowerCase()) {
        throw new BadRequestException({ error: { code: 'SELF_REMOVAL', message: '不能移除自己;如需退出请联系其他管理员' } });
      }
      await assertNotEnterpriseOwner(tx, tenant.workspaceId, membership.id);
      if (membership.role === 'admin') {
        if (!(await hasOtherAvailableAdmin(tx, tenant.workspaceId, membership.id))) {
          throw new ConflictException({ error: { code: 'LAST_ADMIN', message: '工作空间至少需要一名管理员' } });
        }
      }
      await tx.membership.update({ where: { id: membershipId }, data: { status: 'removed' } });
      const revoked = await tx.session.updateManyAndReturn({
        where: {
          realm: 'tenant',
          subjectType: 'user',
          subjectId: membership.userId,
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
          action: 'members.remove',
          target: membershipId,
        },
      });
      return { userId: membership.userId, revokedSessions: revoked };
    });
    this.realtime.disconnectWorkspaceAccess(tenant.workspaceId, userId);
    this.realtime.disconnectSessions(revokedSessions);
    return { data: { ok: true } };
  }
}
