import { HttpException, Injectable, Logger } from '@nestjs/common';
import { ChannelTenantWrite, type ChannelWriteActor } from '../channel-tenant-write.service.js';
import { channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { publishBatchError, publishBatchNotFound } from './publish-batch-errors.js';
import { PublishExecutionRegistry } from './publish-execution.registry.js';
import type { PublishStatusInspection } from './publish-execution.types.js';
import { PublishResultRepository } from './publish-result.repository.js';

const defaultLimit = 20;
const maximumLimit = 100;
const statusTimeoutMs = 10_000;

function optionalTaskId(value: unknown, name: string): string | null {
  if (value === undefined) return null;
  const id = typeof value === 'string' ? channelWorkspaceId(value) : null;
  if (!id) throw publishBatchError(400, 'VALIDATION_ERROR', name + ' 需要有效的公开 ID');
  return id;
}

function taskId(value: string): string {
  const id = channelWorkspaceId(value);
  if (!id) throw publishBatchNotFound();
  return id;
}

@Injectable()
export class PublishResultService {
  private readonly logger = new Logger(PublishResultService.name);

  constructor(
    private readonly repository: PublishResultRepository,
    private readonly tenantWrite: ChannelTenantWrite,
    private readonly executions: PublishExecutionRegistry,
  ) {}

  async list(workspaceId: string, rawBatchId: unknown, rawCursor: unknown, rawLimit: unknown) {
    const batchId = optionalTaskId(rawBatchId, 'batchId');
    const cursor = optionalTaskId(rawCursor, 'cursor');
    const limit = rawLimit === undefined ? defaultLimit
      : typeof rawLimit === 'string' && /^[1-9][0-9]{0,2}$/.test(rawLimit) ? Number(rawLimit) : Number.NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > maximumLimit) {
      throw publishBatchError(400, 'VALIDATION_ERROR', 'limit 需要 1–100 的整数');
    }
    return this.read(() => this.repository.list(workspaceId, { batchId, cursor, limit }));
  }

  async get(workspaceId: string, rawId: string) {
    const id = taskId(rawId);
    const task = await this.read(() => this.repository.get(workspaceId, id));
    if (!task) throw publishBatchNotFound();
    return task;
  }

  async reconcile(actor: ChannelWriteActor, rawId: string) {
    const id = taskId(rawId);
    const { workspaceId, userId } = actor;
    const access = { requireAdmin: true, disabled: publishBatchNotFound };
    const prepared = await this.tenantWrite.run(actor, async (client) => {
      const task = await this.repository.get(workspaceId, id, client);
      if (!task) throw publishBatchNotFound();
      if (task.status === 'succeeded') return { kind: 'complete', task } as const;
      if (task.status !== 'result_unknown') throw this.notReconcilable();

      const original = await this.repository.original(client, workspaceId, id);
      if (!original) throw this.notReconcilable();
      return { kind: 'inspect', original } as const;
    }, access);
    if (prepared.kind === 'complete') return prepared.task;
    const { original } = prepared;
    const execution = this.executions.find(original);
    if (!execution?.inspectResult) {
      throw publishBatchError(409, 'PUBLISH_RECONCILIATION_UNSUPPORTED', '原分发合同暂不可用于对账');
    }

    // The supplier read can take seconds. Neither tenant locks nor channel transactions span it.
    let result: PublishStatusInspection | null;
    try {
      result = await execution.inspectResult({
        workspaceId, requestId: original.requestId, frozenTarget: original.frozenTarget,
      }, AbortSignal.timeout(statusTimeoutMs));
    } catch {
      result = null;
    }

    const current = await this.tenantWrite.run(actor, async (client) => {
      if (result?.kind === 'succeeded') {
        await this.repository.promote(client, workspaceId, id, userId, original, result.referenceCiphertext, result.publicUrl ?? null);
      }
      const task = await this.repository.get(workspaceId, id, client);
      if (!task) throw publishBatchNotFound();
      return task;
    }, access);
    if (current.status === 'succeeded') return current;
    if (!result) throw publishBatchError(503, 'UPSTREAM_UNAVAILABLE', '渠道暂时无法查询原提交，请稍后重试');
    throw publishBatchError(409, 'PUBLISH_RESULT_STILL_UNKNOWN', '原提交仍缺少明确的发布成功记录');
  }

  private notReconcilable() {
    return publishBatchError(409, 'PUBLISH_RECONCILIATION_NOT_ALLOWED', '该任务没有可对账的待确认提交');
  }

  private async read<T>(query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('渠道发布结果读取失败 ' + channelDatabaseErrorCode(error));
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '渠道分发记录暂不可用');
    }
  }
}
