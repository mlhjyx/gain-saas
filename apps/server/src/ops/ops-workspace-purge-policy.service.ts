import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma, WorkspacePurgeApproval } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { PrismaService } from '../shared/prisma.service.js';

const DAY_MS = 86_400_000;
const REASON_SCHEMA = z.object({ reason: z.string() }).strict();
const UUID = z.string().uuid().transform((value) => value.toLowerCase());
const CONTROL_CHARACTERS = /[\p{Cc}\p{Cf}]/u;
const EMAIL_LIKE_TEXT = /[^\s@]+@[\p{L}\p{N}.-]+/u;

type WorkspaceState = { status: string; statusNote: string | null; inactiveSince: Date | null };

@Injectable()
export class OpsWorkspacePurgePolicy {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
  ) {}

  assertExecutor(actorId: string): void {
    if (!this.config.OPS_WORKSPACE_PURGE_EXECUTOR_IDS.includes(actorId)) {
      throw new ForbiddenException({ error: {
        code: 'WORKSPACE_PURGE_FORBIDDEN', message: '当前运营账号没有整空间物理清理权限',
      } });
    }
  }

  cooldown(workspace: WorkspaceState, now: Date) {
    const cooldownDays = this.config.OPS_WORKSPACE_PURGE_COOLDOWN_DAYS;
    const eligibleAt = workspace.inactiveSince
      ? new Date(workspace.inactiveSince.getTime() + cooldownDays * DAY_MS)
      : null;
    const remainingDays = eligibleAt
      ? Math.max(0, Math.ceil((eligibleAt.getTime() - now.getTime()) / DAY_MS))
      : null;
    let blockedBy: 'purged' | 'active' | 'unknown' | 'cooldown' | null = null;
    if (workspace.statusNote === 'PURGED') blockedBy = 'purged';
    else if (workspace.status !== 'DISABLED' && workspace.status !== 'ARCHIVED') blockedBy = 'active';
    else if (remainingDays === null) blockedBy = 'unknown';
    else if (remainingDays > 0) blockedBy = 'cooldown';
    return {
      cooldownDays,
      inactiveSince: workspace.inactiveSince?.toISOString() ?? null,
      eligibleAt: eligibleAt?.toISOString() ?? null,
      remainingDays,
      blockedBy,
    };
  }

  async eligibility(workspaceId: string, actorId: string) {
    this.assertWorkspaceId(workspaceId);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const workspace = await this.loadWorkspace(tx, workspaceId);
      const now = new Date();
      const cooldown = this.cooldown(workspace, now);
      const canExecute = this.config.OPS_WORKSPACE_PURGE_EXECUTOR_IDS.includes(actorId);
      const canApprove = this.isApprover(actorId);
      const canUseException = cooldown.blockedBy === 'cooldown' || cooldown.blockedBy === 'unknown';
      const open = canUseException && (canExecute || canApprove)
        ? await this.openApproval(tx, workspaceId, workspace.inactiveSince, now)
        : null;
      const approval = open && await this.hasActiveOperators(tx, open) ? open : null;
      const isRequester = approval?.requestedBy === actorId;
      return {
        ...cooldown,
        canExecute,
        configured: Boolean(this.config.WORKSPACE_PURGE_INTERNAL_SERVICE_TOKEN),
        canRequestApproval: canExecute && canUseException && !approval,
        canApproveRequest: Boolean(canApprove && approval && !approval.approvedAt && !isRequester),
        approvalPendingForOtherExecutor: Boolean(approval && !canApprove && !isRequester),
        approvalReady: Boolean(approval?.approvedAt && isRequester && canExecute),
        approval: approval && (isRequester || canApprove) ? this.serializeApproval(approval) : null,
      };
    });
  }

  async requestApproval(workspaceId: string, actorId: string, body: unknown) {
    this.assertExecutor(actorId);
    const parsed = REASON_SCHEMA.safeParse(body);
    const reason = parsed.data?.reason.trim() ?? '';
    if (!parsed.success || !reason || reason.length > 500) {
      throw new BadRequestException({ error: {
        code: 'WORKSPACE_PURGE_REASON_REQUIRED', message: '请输入 1 至 500 字的提前清理理由',
      } });
    }
    if (CONTROL_CHARACTERS.test(parsed.data.reason) || EMAIL_LIKE_TEXT.test(reason)) {
      throw new BadRequestException({ error: {
        code: 'WORKSPACE_PURGE_REASON_PRIVATE',
        message: '清理理由不得含邮箱或控制字符，请填写不含客户个人资料的理由或工单号',
      } });
    }
    return this.withExceptionWorkspace(workspaceId, async (tx, workspace, now) => {
      const existing = await this.openApproval(tx, workspaceId, workspace.inactiveSince, now);
      if (existing && await this.hasActiveOperators(tx, existing)) {
        throw new ConflictException({ error: {
          code: 'WORKSPACE_PURGE_APPROVAL_PENDING', message: '此空间已有有效的提前清理申请',
        } });
      }
      if (existing) {
        await tx.workspacePurgeApproval.update({ where: { id: existing.id }, data: { expiresAt: now } });
      }
      const approval = await tx.workspacePurgeApproval.create({ data: {
        workspaceId,
        inactiveSince: workspace.inactiveSince,
        requestedBy: actorId,
        reason,
        requestedAt: now,
        expiresAt: new Date(now.getTime() + DAY_MS),
      } });
      await tx.auditLog.create({ data: {
        realm: 'ops', actorId, workspaceId, action: 'workspace.purge.approval_requested', target: approval.id,
      } });
      return this.serializeApproval(approval);
    });
  }

  async approve(workspaceId: string, approvalId: string, actorId: string, expectedName?: string) {
    if (!this.isApprover(actorId)) {
      throw new ForbiddenException({ error: {
        code: 'WORKSPACE_PURGE_APPROVER_REQUIRED', message: '仅有审批权限的负责人可以批准提前清理',
      } });
    }
    const parsedId = UUID.safeParse(approvalId);
    if (!parsedId.success) throw this.invalidApproval();
    return this.withExceptionWorkspace(workspaceId, async (tx, workspace, now) => {
      if (expectedName !== undefined) {
        const [target] = await tx.$queryRaw<Array<{name:string}>>`SELECT name FROM public.workspace
          WHERE id=${workspaceId}::uuid FOR UPDATE`;
        if (target?.name !== expectedName) throw new ConflictException({error:{code:'WORKSPACE_PURGE_STATE_MISMATCH'}});
      }
      const request = await this.openApproval(tx, workspaceId, workspace.inactiveSince, now);
      if (!request || request.id !== parsedId.data || request.approvedAt || !await this.hasActiveOperators(tx, request)) {
        throw this.invalidApproval();
      }
      if (request.requestedBy === actorId) {
        throw new ForbiddenException({ error: {
          code: 'WORKSPACE_PURGE_SELF_APPROVAL', message: '申请人不能批准自己的提前清理申请',
        } });
      }
      const approval = await tx.workspacePurgeApproval.update({ where: { id: request.id }, data: {
        approvedBy: actorId,
        approvedAt: now,
        expiresAt: new Date(now.getTime() + DAY_MS),
      } });
      await tx.auditLog.create({ data: {
        realm: 'ops', actorId, workspaceId, action: 'workspace.purge.approval_granted', target: approval.id,
      } });
      return this.serializeApproval(approval);
    });
  }

  async authorizeStart(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    workspace: WorkspaceState,
    actorId: string,
    now: Date,
    approvalId?: string,
  ) {
    const cooldown = this.cooldown(workspace, now);
    if (cooldown.blockedBy === 'active' || cooldown.blockedBy === 'purged') {
      throw new ConflictException({ error: {
        code: 'WORKSPACE_PURGE_REQUIRES_INACTIVE', message: '工作空间必须先停用或归档',
      } });
    }
    if (!approvalId) {
      if (!cooldown.blockedBy) return null;
      throw new ConflictException({ error: {
        code: 'WORKSPACE_PURGE_COOLDOWN',
        message: cooldown.blockedBy === 'unknown'
          ? '缺少可靠的停用时间，需取得提前清理批准'
          : `停用尚未满 ${cooldown.cooldownDays} 天，需取得提前清理批准`,
      } });
    }
    if (!cooldown.blockedBy) throw this.invalidApproval();
    const approval = await this.openApproval(tx, workspaceId, workspace.inactiveSince, now);
    if (
      !approval || approval.id !== approvalId || approval.requestedBy !== actorId ||
      !approval.approvedBy || !approval.approvedAt ||
      approval.approvedBy === actorId || !await this.hasActiveApprover(tx, approval.approvedBy)
    ) {
      throw this.invalidApproval();
    }
    await tx.workspacePurgeApproval.update({ where: { id: approvalId }, data: { consumedAt: now } });
    return {
      exceptionApprovalId: approval.id,
      exceptionReason: approval.reason,
      approvedBy: approval.approvedBy,
      approvedAt: approval.approvedAt,
    };
  }

  invalidApproval() {
    return new ConflictException({ error: {
      code: 'WORKSPACE_PURGE_APPROVAL_INVALID',
      message: '提前清理批准无效、已过期或已用。如已有清理回执，请查看回执或使用原幂等键重试',
    } });
  }

  private async withExceptionWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient, workspace: WorkspaceState, now: Date) => Promise<T>,
  ): Promise<T> {
    this.assertWorkspaceId(workspaceId);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockFollowupClass(tx, workspaceId, 'exclusive');
      const workspace = await this.loadWorkspace(tx, workspaceId);
      const now = new Date();
      const { blockedBy } = this.cooldown(workspace, now);
      if (blockedBy !== 'cooldown' && blockedBy !== 'unknown') {
        throw new ConflictException({ error: {
          code: 'WORKSPACE_PURGE_EXCEPTION_UNAVAILABLE', message: '该空间当前不可申请提前清理',
        } });
      }
      return fn(tx, workspace, now);
    });
  }

  private assertWorkspaceId(workspaceId: string): void {
    if (!UUID.safeParse(workspaceId).success) {
      throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND', message: '工作空间不存在' } });
    }
  }

  private async loadWorkspace(tx: Prisma.TransactionClient, workspaceId: string): Promise<WorkspaceState> {
    const workspace = await tx.workspace.findUnique({
      where: { id: workspaceId },
      select: { status: true, statusNote: true, inactiveSince: true },
    });
    if (!workspace) {
      throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND', message: '工作空间不存在' } });
    }
    return workspace;
  }

  private openApproval(tx: Prisma.TransactionClient, workspaceId: string, inactiveSince: Date | null, now: Date) {
    return tx.workspacePurgeApproval.findFirst({
      where: { workspaceId, inactiveSince, consumedAt: null, expiresAt: { gt: now } },
      orderBy: { requestedAt: 'desc' },
    });
  }

  private isApprover(actorId: string): boolean {
    return this.config.OPS_WORKSPACE_PURGE_APPROVER_IDS.includes(actorId);
  }

  private async hasActiveApprover(tx: Prisma.TransactionClient, approverId: string): Promise<boolean> {
    if (!this.isApprover(approverId)) return false;
    return Boolean(await tx.opsUser.findFirst({ where: { id: approverId, status: 'active' }, select: { id: true } }));
  }

  private async hasActiveOperators(
    tx: Prisma.TransactionClient,
    approval: Pick<WorkspacePurgeApproval, 'requestedBy' | 'approvedBy'>,
  ): Promise<boolean> {
    if (!this.config.OPS_WORKSPACE_PURGE_EXECUTOR_IDS.includes(approval.requestedBy)) return false;
    const requester = await tx.opsUser.findFirst({
      where: { id: approval.requestedBy, status: 'active' },
      select: { id: true },
    });
    return Boolean(requester) && (!approval.approvedBy || await this.hasActiveApprover(tx, approval.approvedBy));
  }

  private serializeApproval(approval: WorkspacePurgeApproval) {
    return {
      id: approval.id,
      requestedBy: approval.requestedBy,
      reason: approval.reason,
      requestedAt: approval.requestedAt.toISOString(),
      approvedBy: approval.approvedBy,
      approvedAt: approval.approvedAt?.toISOString() ?? null,
      expiresAt: approval.expiresAt.toISOString(),
    };
  }
}
