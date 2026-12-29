import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { z } from 'zod';
import { AdminAccessService, type AdminActor, type HighRiskConfirmation } from './access.service.js';
import { AdminBridgeClient } from './admin-bridge.client.js';
import { AdminDatabase } from './admin-database.js';

const workspaceStatusSchema = z.enum(['ACTIVE', 'DISABLED', 'ARCHIVED']);
const noteSchema = z.string().trim().max(300).regex(/^[^\p{Cc}\p{Cf}]*$/u);
const confirmationSchema = z.strictObject({
  targetId: z.string(),
  targetLabel: z.string(),
  consequence: z.string(),
  confirmed: z.boolean(),
});
const updateStatusInputSchema = z.strictObject({
  status: workspaceStatusSchema,
  note: noteSchema.optional(),
  confirmation: confirmationSchema.optional(),
});

const workspaceInfoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  status: workspaceStatusSchema,
  statusNote: z.string().nullable(),
});

const listEnvelopeSchema = z.object({
  data: z.object({
    workspaces: z.array(z.object({
      id: z.uuid(),
      name: z.string(),
      status: workspaceStatusSchema,
    })),
  }),
});

const detailEnvelopeSchema = z.object({
  data: z.object({
    workspace: workspaceInfoSchema,
    memberSummary: z.object({
      total: z.number().int().nonnegative(),
      active: z.number().int().nonnegative(),
      pendingActivation: z.number().int().nonnegative(),
    }),
    registry: z.object({ enabled: z.boolean() }).nullable(),
    storageQuota: z.object({
      workspaceId: z.uuid(),
      maxDocumentsPerWorkspace: z.number().int().nonnegative(),
      maxDocumentsPerCompany: z.number().int().nonnegative(),
      maxBytesPerWorkspace: z.string().regex(/^\d+$/),
    }),
    activeSessions: z.number().int().nonnegative(),
    engine: z.object({
      available: z.boolean(),
      exists: z.boolean(),
      sellerDocuments: z.object({
        total: z.number().int().nonnegative(),
        totalBytes: z.number().int().nonnegative().nullable(),
        pendingUpload: z.number().int().nonnegative(),
      }).nullable(),
    }),
  }),
});

const diagnoseEnvelopeSchema = z.object({
  data: z.object({
    workspaceId: z.uuid(),
    checkedAt: z.iso.datetime(),
    workspace: workspaceInfoSchema,
    summary: z.object({
      activeMembers: z.number().int().nonnegative(),
      pendingActivationMembers: z.number().int().nonnegative(),
      activeSessions: z.number().int().nonnegative(),
      totalDocuments: z.number().int().nonnegative().nullable(),
      totalBytes: z.number().int().nonnegative().nullable(),
      pendingUpload: z.number().int().nonnegative().nullable(),
      recentRunsCount: z.number().int().nonnegative().nullable(),
      failedRunsCount: z.number().int().nonnegative().nullable(),
      unpublishedOutboxCount: z.number().int().nonnegative().nullable(),
      parkedOutboxCount: z.number().int().nonnegative().nullable(),
    }),
    checks: z.array(z.object({
      key: z.enum(['workspace_status', 'registry_sync', 'members', 'engine_connectivity', 'outbox', 'recent_runs']),
      label: z.string().min(1),
      status: z.enum(['ok', 'warn', 'error', 'unknown']),
      summary: z.string().min(1),
    })),
  }),
});

const statusUpdateEnvelopeSchema = z.object({
  data: z.object({
    workspace: z.object({
      id: z.uuid(),
      name: z.string(),
      status: workspaceStatusSchema,
      statusUpdatedAt: z.string().nullable().optional(),
    }),
  }),
});

export function workspaceStatusConsequence(status: 'DISABLED' | 'ARCHIVED', workspaceName: string): string {
  return status === 'DISABLED'
    ? `停用工作空间 ${workspaceName}，立即撤销全部租户会话与执行授权并停止后台调度`
    : `归档工作空间 ${workspaceName}，立即撤销全部租户会话与执行授权并停止后台调度`;
}

function invalidBridgeResponse(): BadGatewayException {
  return new BadGatewayException({
    code: 'ADMIN_BRIDGE_INVALID_RESPONSE',
    message: '内部桥接返回格式异常',
  });
}

@Injectable()
export class AdminWorkspaceOpsService {
  constructor(
    private readonly db: AdminDatabase,
    private readonly access: AdminAccessService,
    private readonly bridge: AdminBridgeClient,
  ) {}

  /** Platform super_admin workspace directory (includes DISABLED / ARCHIVED workspaces for recovery). */
  async list(actor: AdminActor) {
    await this.db.$transaction(tx => this.access.requirePlatform(tx, actor, 'platform.workspaces.manage'));
    const raw = await this.bridge.request<unknown>({
      actorId: actor.opsUserId,
      action: 'workspace.list.read',
      method: 'GET',
      path: '/api/internal/admin-bridge/ops/workspaces',
      timeoutMs: 15_000,
    });
    const parsed = listEnvelopeSchema.safeParse(raw);
    if (!parsed.success) throw invalidBridgeResponse();
    return parsed.data;
  }

  private async requireReadScope(
    actor: AdminActor, workspaceId: string,
    diagnosis?: z.infer<typeof diagnoseEnvelopeSchema>['data'],
  ) {
    await this.db.$transaction(async tx => {
      const session = await this.access.session(tx, actor);
      const hasPlatformManage =
        session.platformRole === 'super_admin' &&
        Boolean(session.platformActions?.includes('platform.workspaces.manage'));
      const workspaceGrant = session.workspaces.find(w => w.id === workspaceId);
      if (!hasPlatformManage && !workspaceGrant?.actions.includes('diagnose')) {
        throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
      }
      if (diagnosis) {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
        await tx.adminSupportAudit.create({
          data: {
            workspaceId, actorId: actor.opsUserId, action: 'workspace.diagnose',
            detail: {
              checkedAt: diagnosis.checkedAt,
              checks: diagnosis.checks.map(({ key, status }) => ({ key, status })),
            },
          },
        });
      }
    });
  }

  async detail(actor: AdminActor, workspaceId: string) {
    await this.requireReadScope(actor, workspaceId);
    const raw = await this.bridge.request<unknown>({
      actorId: actor.opsUserId,
      action: 'workspace.detail.read',
      method: 'GET',
      path: `/api/internal/admin-bridge/ops/workspaces/${workspaceId}/detail`,
      timeoutMs: 15_000,
    });
    const parsed = detailEnvelopeSchema.safeParse(raw);
    if (!parsed.success || parsed.data.data.workspace.id.toLowerCase() !== workspaceId ||
        parsed.data.data.storageQuota.workspaceId.toLowerCase() !== workspaceId) {
      throw invalidBridgeResponse();
    }
    return parsed.data;
  }

  async diagnose(actor: AdminActor, workspaceId: string) {
    await this.requireReadScope(actor, workspaceId);
    const raw = await this.bridge.request<unknown>({
      actorId: actor.opsUserId,
      action: 'workspace.diagnose.read',
      method: 'GET',
      path: `/api/internal/admin-bridge/ops/workspaces/${workspaceId}/diagnose`,
      timeoutMs: 20_000,
    });
    const parsed = diagnoseEnvelopeSchema.safeParse(raw);
    if (!parsed.success || parsed.data.data.workspaceId.toLowerCase() !== workspaceId ||
        parsed.data.data.workspace.id.toLowerCase() !== workspaceId) {
      throw invalidBridgeResponse();
    }
    // Recheck the live grant after querying the engine. Return results only after
    // recording this actor's diagnosis, including partially unavailable checks.
    await this.requireReadScope(actor, workspaceId, parsed.data.data);
    return parsed.data;
  }

  async updateStatus(
    actor: AdminActor,
    workspaceId: string,
    rawInput: unknown,
  ) {
    const parsedInput = updateStatusInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      throw new BadRequestException({ code: 'INVALID_WORKSPACE_STATUS_INPUT' });
    }
    const { status, note, confirmation } = parsedInput.data;
    const trimmedNote = note && note.length > 0 ? note : undefined;
    if (trimmedNote === 'PURGED') {
      throw new BadRequestException({ code: 'INVALID_WORKSPACE_STATUS_INPUT' });
    }

    // Determine whether caller acts via workspace super_admin grant or explicit platform super_admin grant.
    const authMode = await this.db.$transaction(async tx => {
      const session = await this.access.session(tx, actor);
      const workspaceGrant = session.workspaces.find(w => w.id === workspaceId);
      const isWsSuper =
        workspaceGrant?.consoleRole === 'super_admin' &&
        workspaceGrant.actions.includes('platform.manage') &&
        workspaceGrant.actions.includes('high_risk.emergency');
      const isPlatformSuper =
        session.platformRole === 'super_admin' &&
        Boolean(session.platformActions?.includes('platform.workspaces.manage'));
      if (!isWsSuper && !isPlatformSuper) {
        throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
      }
      return { isWsSuper, isPlatformSuper, workspaceName: workspaceGrant?.name ?? null };
    });

    let expectedName = authMode.workspaceName;
    if ((status === 'DISABLED' || status === 'ARCHIVED') && !expectedName) {
      // Platform super_admin acting on a workspace outside active workspace grants:
      // derive authoritative targetLabel from SaaS bridge before verifying confirmation.
      const detail = await this.detail(actor, workspaceId);
      expectedName = detail.data.workspace.name;
    }

    // Re-check live session & high-risk confirmation inside AdminDatabase right before writing.
    await this.db.$transaction(async tx => {
      if (status === 'DISABLED' || status === 'ARCHIVED') {
        // Validate the live session and the complete preview first. Only a valid
        // confirmation for an outdated name should ask the operator to refresh.
        const previewName = confirmation?.targetLabel ?? '';
        const expected = {
          targetId: workspaceId,
          consequence: workspaceStatusConsequence(status, previewName),
        };
        if (authMode.isWsSuper) {
          await this.access.requireHighRisk(
            tx, actor, workspaceId, 'high_risk.emergency',
            confirmation as HighRiskConfirmation | undefined, expected,
          );
        } else {
          await this.access.requirePlatformHighRisk(
            tx, actor, 'platform.workspaces.manage',
            confirmation as HighRiskConfirmation | undefined, expected,
          );
        }
        if (previewName !== expectedName) {
          throw new ConflictException({ code: 'WORKSPACE_CONFIRMATION_CHANGED' });
        }
      } else if (authMode.isWsSuper) {
        await this.access.require(tx, actor, workspaceId, 'platform.manage');
      } else {
        await this.access.requirePlatform(tx, actor, 'platform.workspaces.manage');
      }
    });

    const raw = await this.bridge.request<unknown>({
      actorId: actor.opsUserId,
      action: 'workspace.status.update',
      method: 'POST',
      path: `/api/internal/admin-bridge/ops/workspaces/${workspaceId}/status`,
      body: {
        status,
        ...(status !== 'ACTIVE' ? { confirmedName: expectedName } : {}),
        ...(trimmedNote ? { note: trimmedNote } : {}),
      },
      timeoutMs: 15_000,
    });
    const parsed = statusUpdateEnvelopeSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.data.workspace.id.toLowerCase() !== workspaceId ||
      parsed.data.data.workspace.status !== status
    ) {
      throw invalidBridgeResponse();
    }

    // The primary audit is atomic with the change. The admin-only projection uses a
    // different database role and may fail after the workspace-scoped session is invalidated.
    const mirrored = await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
      await tx.adminSupportAudit.create({
        data: {
          workspaceId,
          actorId: actor.opsUserId,
          action: 'workspace.status',
          detail: { status },
        },
      });
      return true;
    }).catch(() => false);

    return { data: { ...parsed.data.data, auditMirrored: mirrored } };
  }
}
