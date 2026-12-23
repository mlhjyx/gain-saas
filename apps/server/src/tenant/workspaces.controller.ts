import { BadRequestException, Body, ForbiddenException, GoneException, HttpException, Controller, Get, NotFoundException, Optional, Param, Patch, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import { EngineHttp } from '../bff/engine-http.js';
import { assertNotEnterpriseOwner, hasOtherAvailableAdmin, lockMembershipActor } from './available-admin.js';
import { TenantGuard } from './tenant.guard.js';
import { SESSION_COOKIE, SessionService } from './session.service.js';
import { RealtimeEventsService } from './realtime-events.service.js';

/**
 * 工作空间管理(A3/SD2):一企一空间——空间随企业注册创建，成员经邀请加入；
 * 这里只做列表、改名（联动引擎 PATCH /api/v1/workspace）、退出（创建端点 410 退役）。
 */
@Controller('api/workspaces')
@UseGuards(TenantGuard)
export class WorkspacesController {
  private currentWorkspace(req: Request, input: string): string {
    const workspaceId = req.tenant!.workspaceId.toLowerCase();
    if (input.toLowerCase() !== workspaceId) {
      throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND', message: '工作空间不存在' } });
    }
    return workspaceId;
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly sessions: SessionService,
    private readonly realtime: RealtimeEventsService,
    @Optional() private readonly engine?: EngineHttp,
  ) {}

  @Get()
  async list(@Req() req: Request) {
    const tenant = req.tenant!;
    const memberships = await this.prisma.$queryRaw<
      Array<{ workspace_id: string; workspace_name: string; workspace_status: string; role: string }>
    >`SELECT workspace_id, workspace_name, workspace_status, role
        FROM public.app_list_user_workspaces(${tenant.userId}::uuid)
        WHERE workspace_id = ${tenant.workspaceId}::uuid`;
    return {
      data: memberships.map((membership) => ({
        id: membership.workspace_id,
        name: membership.workspace_name,
        role: membership.role,
        current: true,
      })),
    };
  }

  @Post()
  async create() {
    // 一企一空间（2026-11-21）：工作空间只在注册新企业时创建，不再开放自助多开。
    // 路由保留但返回 410 Gone（与 PRD/changelog 的「410 退役」一致）；同事加入走邀请（/api/members/invite）。
    throw new GoneException({
      error: { code: 'WORKSPACE_CREATE_RETIRED', message: '工作空间随企业注册创建，同事请通过邀请加入' },
    });
  }

  @Patch(':workspaceId')
  async rename(@Req() req: Request, @Param('workspaceId') inputWorkspaceId: string, @Body() body: Record<string, unknown>) {
    const workspaceId = this.currentWorkspace(req, inputWorkspaceId);
    const tenant = req.tenant!;
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 128) : '';
    if (!name) throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '工作空间名称必填' } });
    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const membership = await tx.membership.findFirst({
        where: { userId: tenant.userId, workspaceId, status: 'active' },
        include: { workspace: { select: { status: true } } },
      });
      if (!membership) throw new NotFoundException({ error: { code: 'NOT_A_MEMBER', message: '你不属于该工作空间' } });
      if (membership.workspace.status !== 'ACTIVE') {
        throw new ForbiddenException({ error: { code: 'WORKSPACE_DISABLED', message: '该工作空间已停用，请联系运营' } });
      }
      if (membership.role !== 'admin') {
        throw new BadRequestException({ error: { code: 'FORBIDDEN', message: '只有管理员可以修改工作空间名称' } });
      }
    });
    let engineSynced = false;
    if (this.engine) {
      let engineRes;
      try {
        engineRes = await this.engine.call(
          { userId: tenant.userId, workspaceId, role: 'admin' },
          'PATCH',
          '/workspace',
          { body: { name } },
        );
      } catch {
        throw new HttpException({ error: { code: 'MODEL_UPSTREAM_UNUSABLE' } }, 502);
      }
      if (engineRes.status >= 400) {
        throw this.engine.clientException(engineRes.status, engineRes.body, engineRes.headers);
      }
      engineSynced = true;
    }
    const updated = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.workspace.update({ where: { id: workspaceId }, data: { name } }),
    );
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId,
      action: 'workspaces.rename',
      target: workspaceId,
      detail: { name, engineSynced },
    });
    return { data: { id: updated.id, name: updated.name } };
  }

  @Post(':workspaceId/leave')
  async leave(@Req() req: Request, @Res({ passthrough: true }) res: Response, @Param('workspaceId') inputWorkspaceId: string) {
    const tenant = req.tenant!;
    const workspaceId = this.currentWorkspace(req, inputWorkspaceId);
    const revokedSessions = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const membership = await lockMembershipActor(tx, workspaceId, tenant.userId, false);
      await assertNotEnterpriseOwner(tx, workspaceId, membership.id);
      const activeMembers = await tx.membership.count({ where: { workspaceId, status: 'active' } });
      if (activeMembers <= 1) {
        throw new BadRequestException({ error: { code: 'LAST_MEMBER', message: '你是这个工作空间的最后一名成员，不能退出' } });
      }
      if (membership.role === 'admin' && !(await hasOtherAvailableAdmin(tx, workspaceId, membership.id))) {
        throw new BadRequestException({ error: { code: 'LAST_ADMIN', message: '工作空间至少需要一名管理员；请先移交管理员角色' } });
      }
      await tx.membership.update({ where: { id: membership.id }, data: { status: 'left' } });
      return tx.session.updateManyAndReturn({
        where: {
          realm: 'tenant',
          subjectType: 'user',
          subjectId: tenant.userId,
          OR: [{ workspaceId }, { workspaceId: null }],
          revokedAt: null,
        },
        data: { revokedAt: new Date() },
        select: { jti: true },
      });
    });
    this.realtime.disconnectWorkspaceAccess(workspaceId, tenant.userId);
    this.realtime.disconnectSessions(revokedSessions);
    await this.audit.record({ realm: 'tenant', actorId: tenant.userId, workspaceId, action: 'workspaces.leave', target: workspaceId });
    const clearOpts = this.sessions.clearCookieOptions?.();
    if (clearOpts) res.clearCookie(SESSION_COOKIE, clearOpts);
    else res.clearCookie(SESSION_COOKIE);
    return { data: { left: true, currentWorkspace: true } };
  }
}
