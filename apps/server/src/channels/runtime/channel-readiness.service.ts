import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { ChannelRepository } from '../persistence/channel.repository.js';
import { p0PublishBatchPolicy } from '../publishing/publish-batch-policy.js';
import { ChannelPublishStorage } from './channel-publish-storage.js';
import { ChannelRuntimeRepository } from './channel-runtime.repository.js';

@Injectable()
export class ChannelReadinessService {
  private readonly logger = new Logger(ChannelReadinessService.name);

  constructor(
    private readonly database: ChannelDatabase,
    private readonly channelRepository: ChannelRepository,
    private readonly runtime: ChannelRuntimeRepository,
    private readonly storage: ChannelPublishStorage,
    @Inject(CHANNEL_CONFIG) private readonly config: ChannelConfig,
  ) {}

  async inspect(workspaceId: string) {
    const [schema, storage] = await Promise.all([this.database.schemaStatus(), this.storage.check()]);
    const snapshot = schema.state === 'ready' ? await this.readPublishingState(workspaceId) : null;
    const worker = snapshot?.worker ?? { state: 'unavailable', lastHeartbeatAt: null, liveProcesses: 0 };
    const publishWorker = snapshot?.publishWorker ?? { state: 'unavailable', liveProcesses: 0, executionContract: 'unavailable' };
    const { executionContract } = publishWorker;
    const enabled = snapshot?.enabled ?? null;
    return {
      schema,
      worker,
      publishing: {
        enabled,
        ready: enabled === true && worker.state === 'ready' && executionContract === 'ready' && storage === 'ready',
        executionContract,
        liveWorkers: publishWorker.liveProcesses,
        workerState: publishWorker.state,
        storage,
        queue: snapshot?.queue ?? null,
      },
      personalWhatsApp: { enabled: false, ready: false },
    };
  }

  async requirePublishingReady(workspaceId: string): Promise<void> {
    const { publishing } = await this.inspect(workspaceId);
    if (!publishing.ready) {
      throw new ServiceUnavailableException({
        error: {
          code: publishing.enabled === false ? 'CHANNEL_PUBLISHING_DISABLED' : 'CHANNEL_PUBLISHING_NOT_READY',
          message: '当前工作空间暂不可受理新的渠道分发任务',
        },
      });
    }
  }

  async getCleanupProgress(workspaceId: string, requestId: string) {
    const schema = await this.database.schemaStatus();
    return schema.state === 'ready' ? this.runtime.getCleanupProgress(workspaceId, requestId) : [];
  }

  async getPublishTaskDiagnostic(workspaceId: string, taskId: string) {
    return this.database.configured ? this.runtime.getPublishTaskDiagnostic(workspaceId, taskId) : null;
  }

  private async readPublishingState(workspaceId: string) {
    try {
      const freshnessMs = this.config.worker.heartbeatMs * 3;
      const providers = await this.channelRepository.enabledProviders(workspaceId);
      const routes = providers.flatMap((provider) => {
        const definition = p0PublishBatchPolicy.platforms.find((item) => item.provider === provider);
        return definition ? [{
          provider: definition.provider,
          executionAdapter: definition.executionAdapter,
          capabilityVersion: definition.constraintVersion,
        }] : [];
      });
      const [latest, workerStates, queue] = await Promise.all([
        this.runtime.latestHeartbeat(freshnessMs),
        Promise.all(routes.map((route) => this.runtime.getPublishWorkerState(route, freshnessMs))),
        this.runtime.getQueueSnapshot(workspaceId),
      ]);
      let state: 'missing' | 'ready' | 'stopped' | 'stale' = 'missing';
      if (latest) {
        if (latest.stopped_at) state = 'stopped';
        else state = latest.fresh ? 'ready' : 'stale';
      }
      const publishWorker = routes.length
        ? {
          state: workerStates.find((worker) => worker.state !== 'ready')?.state ?? 'ready' as const,
          liveProcesses: Math.max(0, ...workerStates.map((worker) => worker.liveProcesses)),
          executionContract: workerStates.every((worker) => worker.executionContract === 'ready')
            ? 'ready' as const : 'missing' as const,
        }
        : { state: 'missing' as const, liveProcesses: 0, executionContract: 'missing' as const };
      return {
        enabled: providers.length > 0,
        worker: { state, lastHeartbeatAt: latest?.last_seen_at.toISOString() ?? null, liveProcesses: latest?.live_processes ?? 0 },
        publishWorker,
        queue,
      };
    } catch (error) {
      this.logger.warn('渠道就绪数据读取失败 ' + channelDatabaseErrorCode(error));
      return null;
    }
  }
}
