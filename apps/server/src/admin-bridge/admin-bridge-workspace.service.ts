import { BadRequestException, Injectable } from '@nestjs/common';
import { z } from 'zod';
import { OpsService } from '../ops/ops.service.js';

const statusBodySchema = z.strictObject({
  status: z.enum(['ACTIVE', 'DISABLED', 'ARCHIVED']),
  confirmedName: z.string().min(1).optional(),
  note: z.string().trim().max(300).regex(/^[^\p{Cc}\p{Cf}]*$/u).optional(),
});

export interface WorkspaceDiagnoseCheck {
  key: string;
  label: string;
  status: 'ok' | 'warn' | 'error' | 'unknown';
  summary: string;
}

@Injectable()
export class AdminBridgeWorkspaceService {
  constructor(private readonly ops: OpsService) {}

  async list() {
    const workspaces = await this.ops.workspaces();
    return { data: { workspaces } };
  }

  async detail(workspaceId: string) {
    const data = await this.ops.workspaceOverview(workspaceId);
    return { data };
  }

  async diagnose(workspaceId: string) {
    const checkedAt = new Date().toISOString();
    const detail = await this.ops.workspaceOverview(workspaceId);
    const [runs, outbox] = await Promise.all([
      this.ops.runs(workspaceId).catch(() => null),
      this.ops.outboxCounts(workspaceId).catch(() => null),
    ]);

    const { active: activeMembers, pendingActivation: pendingActivationMembers } = detail.memberSummary;
    const { engine } = detail;
    const engineAvailable = engine?.available === true;
    const engineExists = engine?.exists === true;
    const totalDocuments = typeof engine?.sellerDocuments?.total === 'number' ? engine.sellerDocuments.total : null;
    const totalBytes = typeof engine?.sellerDocuments?.totalBytes === 'number' ? engine.sellerDocuments.totalBytes : null;
    const pendingUpload = typeof engine?.sellerDocuments?.pendingUpload === 'number' ? engine.sellerDocuments.pendingUpload : null;

    const recentRunsCount = Array.isArray(runs) ? runs.length : null;
    const failedRunsCount = Array.isArray(runs)
      ? runs.filter((r) => String(r.status ?? '').toUpperCase() === 'FAILED').length
      : null;
    const unpublishedOutboxCount = outbox?.unpublished ?? null;
    const parkedOutboxCount = outbox?.parked ?? null;

    const checks: WorkspaceDiagnoseCheck[] = [
      {
        key: 'workspace_status',
        label: '工作空间状态',
        status: detail.workspace.status === 'ACTIVE' ? 'ok' : detail.workspace.status === 'DISABLED' ? 'warn' : 'error',
        summary:
          detail.workspace.status === 'ACTIVE'
            ? '工作空间处于启用状态'
            : detail.workspace.status === 'DISABLED'
              ? '工作空间已停用，新请求与租户会话已被阻止'
              : '工作空间已归档',
      },
      {
        key: 'registry_sync',
        label: '调度注册开关',
        status:
          detail.registry === null
            ? 'warn'
            : detail.registry.enabled === (detail.workspace.status === 'ACTIVE')
              ? 'ok'
              : 'warn',
        summary:
          detail.registry === null
            ? '缺少 workspace_registry 记录'
            : detail.registry.enabled
              ? '调度注册已启用'
              : '调度注册已关闭',
      },
      {
        key: 'members',
        label: '空间成员与激活',
        status: activeMembers > 0 ? 'ok' : 'warn',
        summary: `活跃成员 ${activeMembers} 人，待激活 ${pendingActivationMembers} 人，活跃会话 ${detail.activeSessions} 个`,
      },
      {
        key: 'engine_connectivity',
        label: '引擎侧空间与资料库',
        status: !engineAvailable ? 'error' : !engineExists ? 'warn' : totalBytes === null ? 'unknown' : 'ok',
        summary: !engineAvailable
          ? '引擎只读查询暂不可用'
          : engineExists
            ? `资料 ${totalDocuments ?? '未知'} 份（${totalBytes === null ? '容量待核实' : totalBytes + ' B'}），待上传占位 ${pendingUpload ?? '未知'} 份`
            : 'SaaS 存在该空间，但引擎侧尚未同步 workspace 记录',
      },
      {
        key: 'outbox',
        label: '引擎事件 Outbox',
        status:
          parkedOutboxCount === null || unpublishedOutboxCount === null
            ? 'unknown'
            : parkedOutboxCount > 0
              ? 'error'
              : unpublishedOutboxCount > 0
                ? 'warn'
                : 'ok',
        summary:
          parkedOutboxCount === null || unpublishedOutboxCount === null
            ? '引擎 Outbox 暂不可读'
            : `待发布 ${unpublishedOutboxCount} 条，滞留停放 ${parkedOutboxCount} 条`,
      },
      {
        key: 'recent_runs',
        label: '近期获客运行',
        status:
          recentRunsCount === null || failedRunsCount === null
            ? 'unknown'
            : failedRunsCount > 0
              ? 'warn'
              : 'ok',
        summary:
          recentRunsCount === null || failedRunsCount === null
            ? '引擎运行记录暂不可读'
            : `近 50 条记录中共 ${recentRunsCount} 次运行，其中失败 ${failedRunsCount} 次`,
      },
    ];

    return {
      data: {
        workspaceId,
        checkedAt,
        workspace: detail.workspace,
        summary: {
          activeMembers,
          pendingActivationMembers,
          activeSessions: detail.activeSessions,
          totalDocuments,
          totalBytes,
          pendingUpload,
          recentRunsCount,
          failedRunsCount,
          unpublishedOutboxCount,
          parkedOutboxCount,
        },
        checks,
      },
    };
  }

  async updateStatus(workspaceId: string, actorId: string, rawBody: unknown) {
    const parsed = statusBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_FAILED', message: '工作空间状态或备注参数不合法' },
      });
    }
    const { status, note, confirmedName } = parsed.data;
    if (status !== 'ACTIVE' && !confirmedName) {
      throw new BadRequestException({ error: { code: 'HIGH_RISK_CONFIRMATION_REQUIRED' } });
    }
    const normalizedNote = note && note.length > 0 ? note : undefined;
    if (normalizedNote === 'PURGED') {
      throw new BadRequestException({
        error: { code: 'VALIDATION_FAILED', message: 'PURGED 为系统保留标记' },
      });
    }
    const data = await this.ops.setWorkspaceStatus(workspaceId, status, actorId, normalizedNote, { confirmedName });
    return { data };
  }
}
