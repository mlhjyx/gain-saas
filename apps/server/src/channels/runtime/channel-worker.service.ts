import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ChannelAuthorizationCleanup } from '../accounts/channel-authorization-cleanup.service.js';
import { ChannelAssetCleanup } from '../assets/channel-asset-cleanup.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelCleanupWorker } from '../cleanup/channel-cleanup.worker.js';
import { ChannelDatabaseError, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { ChatCommandStagingCleanup } from '../chat/chat-command-staging-cleanup.service.js';
import { ChatHooksService } from '../chat/chat-hooks.service.js';
import { ChatCommandWorkerService } from '../chat/chat-command-worker.service.js';
import { ChatPlatformDeliveryWorkerService } from '../chat/chat-platform-delivery-worker.service.js';
import { PublishWorker } from '../publishing/publish-worker.service.js';
import { ChannelRuntimeRepository } from './channel-runtime.repository.js';

@Injectable()
export class ChannelWorker {
  private readonly logger = new Logger(ChannelWorker.name);
  private workerId = '';
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly inFlight = new Map<string, Promise<void>>();
  private running = false;
  private publishStop: AbortController | undefined;

  constructor(
    private readonly runtime: ChannelRuntimeRepository,
    private readonly authorizationCleanup: ChannelAuthorizationCleanup,
    private readonly assetCleanup: ChannelAssetCleanup,
    private readonly channelCleanup: ChannelCleanupWorker,
    private readonly publishing: PublishWorker,
    private readonly chatStagingCleanup: ChatCommandStagingCleanup,
    private readonly chatCommands: ChatCommandWorkerService,
    private readonly chatDeliveries: ChatPlatformDeliveryWorkerService,
    private readonly chatHooks: ChatHooksService,
    @Inject(CHANNEL_CONFIG) private readonly config: ChannelConfig,
  ) {}

  start(): void {
    if (!this.config.CHANNEL_DATABASE_URL) throw new ChannelDatabaseError('CHANNEL_DATABASE_NOT_CONFIGURED');
    if (this.running) return;
    this.running = true;
    const workerId = randomUUID();
    this.workerId = workerId;
    const publishStop = new AbortController();
    this.publishStop = publishStop;
    this.schedule('heartbeat', this.config.worker.heartbeatMs, async () => {
      await this.runtime.heartbeat(workerId, this.publishing.executionRoutes());
    });
    this.schedule('leases', this.config.worker.pollMs, async () => {
      await this.runtime.reclaimExpiredAccountLeases();
    });
    this.schedule('facebook-authorization-cleanup', this.config.worker.pollMs, () => this.authorizationCleanup.tick());
    this.schedule('publish-asset-cleanup', this.config.worker.pollMs, () => this.assetCleanup.tick());
    this.schedule('channel-cleanup-requests', this.config.worker.pollMs, () => this.channelCleanup.tick());
    this.schedule('publish-tasks', this.config.worker.pollMs, () => this.publishing.tick(workerId, publishStop.signal));
    this.schedule('chat-staging-cleanup', this.config.worker.pollMs, async () => { await this.chatStagingCleanup.tick(); });
    this.schedule('chat-commands', this.config.worker.pollMs, async () => { await this.chatCommands.tick(workerId); });
    this.schedule('chat-deliveries', this.config.worker.pollMs, async () => { await this.chatDeliveries.tick(workerId); });
    this.schedule('chat-webhook-recovery', this.config.worker.pollMs, async () => { await this.chatHooks.recoverPendingReceipts('worker:' + workerId); });
    this.logger.log('渠道 Worker 已启动');
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.publishStop?.abort();
    for (const timer of this.timers.splice(0)) clearInterval(timer);

    const markStopped = this.runtime.stopHeartbeat(this.workerId).catch((error: unknown) => {
      this.logger.warn('渠道 Worker 停止标记未写入 ' + channelDatabaseErrorCode(error));
    });
    const pending = [...this.inFlight.values(), markStopped];
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.config.worker.stopTimeoutMs);
    });
    const drained = await Promise.race([Promise.allSettled(pending).then(() => true), timeout]);
    clearTimeout(timer);
    if (!drained) this.logger.warn('渠道 Worker 停止等待超时');
    this.logger.log('渠道 Worker 已停止');
  }

  private schedule(name: string, everyMs: number, action: () => Promise<void>): void {
    const tick = () => {
      if (!this.running || this.inFlight.has(name)) return;
      const pending = action().catch((error: unknown) => {
        this.logger.warn(`渠道 Worker ${name} 本轮失败 ${channelDatabaseErrorCode(error)}`);
      }).finally(() => { this.inFlight.delete(name); });
      this.inFlight.set(name, pending);
    };
    this.timers.push(setInterval(tick, everyMs));
    tick();
  }
}
