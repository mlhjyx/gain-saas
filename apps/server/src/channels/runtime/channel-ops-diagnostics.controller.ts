import { BadRequestException, Controller, Get, Header, NotFoundException, Param, Query, UseGuards } from '@nestjs/common';
import { OpsGuard } from '../../ops/ops.guard.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { ChannelReadinessService } from './channel-readiness.service.js';

@Controller('api/ops/channel-runtime')
@UseGuards(OpsGuard)
export class ChannelOpsDiagnosticsController {
  constructor(private readonly readiness: ChannelReadinessService, private readonly prisma: PrismaService) {}

  @Get('summary')
  @Header('Cache-Control', 'private, no-store')
  async summary() {
    return { data: await this.readiness.inspectRuntime({ service: 'web' }) };
  }

  @Get('diagnostics')
  @Header('Cache-Control', 'private, no-store')
  async diagnostics(@Query('workspaceId') requestedWorkspace: unknown) {
    return { data: await this.readiness.inspect(requiredId(requestedWorkspace, 'workspace'), { service: 'web' }) };
  }

  @Get('cleanup/:requestId')
  @Header('Cache-Control', 'private, no-store')
  async cleanup(@Query('workspaceId') requestedWorkspace: unknown, @Param('requestId') rawId: string) {
    const workspaceId = requiredId(requestedWorkspace, 'workspace');
    const requestId = requiredId(rawId, 'resource');
    const [progress, intents] = await Promise.all([
      this.readiness.getCleanupProgress(workspaceId, requestId),
      this.prisma.withWorkspace(workspaceId, (tx) => tx.channelCleanupOutbox.findMany({
        where: { workspaceId, requestId },
        select: { kind: true, requestedAt: true, requestedBy: true, dispatchedAt: true },
        orderBy: { kind: 'asc' },
      })),
    ]);
    const recorded = new Set(progress.map((item) => item.scope));
    const queued = intents.filter(({ kind }) => !recorded.has(kind)).map((intent) => ({
      scope: intent.kind, status: intent.dispatchedAt ? 'progress_unavailable' : 'pending_dispatch',
      requestedAt: intent.requestedAt, requestedBy: intent.requestedBy,
    }));
    if (!progress.length && !queued.length) throw cleanupNotFound();
    return { data: { workspaceId, requestId, receipts: [...progress, ...queued] } };
  }

  @Get('publish-tasks/:taskId')
  @Header('Cache-Control', 'private, no-store')
  async publishTask(@Query('workspaceId') requestedWorkspace: unknown, @Param('taskId') rawId: string) {
    const workspaceId = requiredId(requestedWorkspace, 'workspace');
    const task = await this.readiness.getPublishTaskDiagnostic(workspaceId, requiredId(rawId, 'resource'));
    if (!task) throw new NotFoundException({ error: { code: 'PUBLISH_TASK_NOT_FOUND', message: '发布任务不存在' } });
    return { data: { workspaceId, ...task } };
  }
}

function requiredId(value: unknown, type: 'workspace' | 'resource'): string {
  const id = typeof value === 'string' ? channelWorkspaceId(value) : null;
  if (!id) {
    throw new BadRequestException({
      error: type === 'workspace'
        ? { code: 'INVALID_WORKSPACE_ID', message: '需要有效的工作空间标识' }
        : { code: 'INVALID_RESOURCE_ID', message: '需要有效的资源标识' },
    });
  }
  return id;
}

function cleanupNotFound() {
  return new NotFoundException({ error: { code: 'CHANNEL_CLEANUP_NOT_FOUND', message: '渠道清理请求不存在' } });
}
