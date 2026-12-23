import { BadRequestException, Body, ForbiddenException, GoneException, HttpException, Controller, Get, NotFoundException, Optional, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import { EngineHttp } from '../bff/engine-http.js';
import { retiredAdmission } from './registration.service.js';
import { TenantGuard } from './tenant.guard.js';

/** 工作空间随企业注册创建。仅保留当前空间的查看和改名。 */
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
    throw new GoneException({
      error: { code: 'WORKSPACE_CREATE_RETIRED', message: '工作空间随企业注册创建，员工账号请联系企业管理员开通' },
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
  async leave() {
    return retiredAdmission();
  }
}
