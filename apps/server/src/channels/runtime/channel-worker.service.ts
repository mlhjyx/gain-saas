import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ChannelAuthorizationCleanup } from '../accounts/channel-authorization-cleanup.service.js';
import { ChannelAssetCleanup } from '../assets/channel-asset-cleanup.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelCleanupWorker } from '../cleanup/channel-cleanup.worker.js';
import {
  ChannelDatabaseError,
  channelDatabaseErrorCode,
  type ChannelSchemaStatus,
} from '../persistence/channel-database.js';
import { ChatCommandStagingCleanup } from '../chat/chat-command-staging-cleanup.service.js';
import { ChatHooksService } from '../chat/chat-hooks.service.js';
import { ChatCommandWorkerService } from '../chat/chat-command-worker.service.js';
import { ChatPlatformDeliveryWorkerService } from '../chat/chat-platform-delivery-worker.service.js';
import { PublishWorker } from '../publishing/publish-worker.service.js';
import { PostEngagementSyncWorker } from '../engagement/post-engagement-sync.worker.js';
import { PersonalWhatsappService } from '../whatsapp/personal-whatsapp.service.js';
import {
  buildChannelRuntimeManifest,
  computeChannelLoopBackoffMs,
  channelWorkerLoopDefinitions,
  type ChannelLoopName,
  type ChannelRuntimeManifest,
} from './channel-runtime-manifest.js';
import { ChannelRuntimeRepository } from './channel-runtime.repository.js';

export interface ChannelWorkerLoopState {
  name: string;
  kind: 'heartbeat' | 'poll';
  intervalMs: number;
  maxBackoffMs: number;
  inFlight: boolean;
  runs: number;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  nextDelayMs: number;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastErrorCode: string | null;
}

export interface ChannelWorkerStatus {
  workerId: string | null;
  running: boolean;
  startedAt: string | null;
  manifest: ChannelRuntimeManifest;
  loops: ChannelWorkerLoopState[];
}

@Injectable()
export class ChannelWorker {
  private readonly logger = new Logger(ChannelWorker.name);
  private workerId = '';
  private startedAt: string | null = null;
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly loopStates = new Map<string, ChannelWorkerLoopState>();
  private readonly nextWarningAt = new Map<string, number>();
  private running = false;
  private publishStop: AbortController | undefined;
  private initialHeartbeat: Promise<boolean> | undefined;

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
    @Optional() private readonly postEngagementSync?: PostEngagementSyncWorker,
    @Optional() private readonly personalWhatsapp?: PersonalWhatsappService,
  ) {}

  start(options?: { schema?: ChannelSchemaStatus }): ChannelRuntimeManifest {
    if (!this.config.CHANNEL_DATABASE_URL) throw new ChannelDatabaseError('CHANNEL_DATABASE_NOT_CONFIGURED');
    if (this.running) return this.getManifest();
    this.running = true;
    const workerId = randomUUID();
    this.workerId = workerId;
    this.startedAt = new Date().toISOString();
    this.loopStates.clear();
    this.nextWarningAt.clear();
    const publishStop = new AbortController();
    this.publishStop = publishStop;

    const manifest = this.getManifest();
    const firstHeartbeat = this.schedule('heartbeat', async () => {
      await this.runtime.heartbeat(workerId, this.publishing.executionRoutes(), {
        chatDeliveryReadyByConfig: manifest.capabilities.chatDeliveryReadyByConfig,
        contentEvidenceConfigured: manifest.dependencies.contentEvidence.configured,
      });
    });
    this.initialHeartbeat = firstHeartbeat.then(async () => {
      if (!this.running || this.workerId !== workerId) return false;
      if (!this.loopStates.get('heartbeat')?.successes) {
        await this.stop();
        return false;
      }
      this.logger.log(JSON.stringify({
        event: 'channel_worker.started',
        workerId,
        pid: process.pid,
        schema: options?.schema ?? null,
        manifest,
      }));
      this.startPolling(workerId, publishStop);
      return true;
    });
    return manifest;
  }

  private startPolling(workerId: string, publishStop: AbortController): void {
    this.schedule('leases', async () => {
      await this.runtime.reclaimExpiredAccountLeases();
    });
    this.schedule('facebook-authorization-cleanup', () => this.authorizationCleanup.tick());
    this.schedule('publish-asset-cleanup', () => this.assetCleanup.tick());
    this.schedule('channel-cleanup-requests', () => this.channelCleanup.tick());
    this.schedule('publish-tasks', () => this.publishing.tick(workerId, publishStop.signal));
    this.schedule('chat-staging-cleanup', async () => {
      await this.chatStagingCleanup.tick();
    });
    this.schedule('chat-commands', async () => {
      await this.chatCommands.tick(workerId);
    });
    this.schedule('chat-deliveries', async () => {
      await this.chatDeliveries.tick(workerId);
    });
    this.schedule('chat-webhook-recovery', async () => {
      await this.chatHooks.recoverPendingReceipts('worker:' + workerId);
    });
    if (this.postEngagementSync) {
      const engagementSync = this.postEngagementSync;
      this.schedule('post-engagement-sync', () => engagementSync.tick(workerId, publishStop.signal));
    }
    if (this.personalWhatsapp) {
      const whatsapp = this.personalWhatsapp;
      this.schedule('personal-whatsapp-unbind-cleanup', async () => {
        await whatsapp.recoverPendingUnbinds();
      });
    }
  }

  async waitForInitialHeartbeat(): Promise<void> {
    if (!await this.initialHeartbeat) throw new ChannelDatabaseError('CHANNEL_WORKER_INITIAL_HEARTBEAT_FAILED');
  }

  getManifest(): ChannelRuntimeManifest {
    const manifest = buildChannelRuntimeManifest(this.config, {
      service: 'channel-worker',
      workerId: this.workerId || null,
      startedAt: this.startedAt,
      activePublishRoutes: this.publishing.executionRoutes(),
    });
    manifest.loops = manifest.loops.filter(({ name }) =>
      (name !== 'post-engagement-sync' || this.postEngagementSync) &&
      (name !== 'personal-whatsapp-unbind-cleanup' || this.personalWhatsapp));
    return manifest;
  }

  getStatus(): ChannelWorkerStatus {
    return {
      workerId: this.workerId || null,
      running: this.running && Boolean(this.loopStates.get('heartbeat')?.successes),
      startedAt: this.startedAt,
      manifest: this.getManifest(),
      loops: [...this.loopStates.values()].map((state) => ({ ...state })),
    };
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.publishStop?.abort();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();

    const markStopped = this.runtime.stopHeartbeat(this.workerId).catch((error: unknown) => {
      this.logger.warn(JSON.stringify({
        event: 'channel_worker.stop_heartbeat_failed',
        workerId: this.workerId,
        errorCode: channelDatabaseErrorCode(error),
      }));
    });
    const pending = [...this.inFlight.values(), markStopped];
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), this.config.worker.stopTimeoutMs);
    });
    const drained = await Promise.race([Promise.allSettled(pending).then(() => true), timeout]);
    clearTimeout(timer);
    if (!drained) {
      this.logger.warn(JSON.stringify({
        event: 'channel_worker.stop_timeout',
        workerId: this.workerId,
        stopTimeoutMs: this.config.worker.stopTimeoutMs,
      }));
    }
    this.logger.log(JSON.stringify({
      event: 'channel_worker.stopped',
      workerId: this.workerId,
      drained,
      loops: [...this.loopStates.values()].map((state) => ({
        name: state.name,
        runs: state.runs,
        successes: state.successes,
        failures: state.failures,
        consecutiveFailures: state.consecutiveFailures,
        lastErrorCode: state.lastErrorCode,
      })),
    }));
  }

  private schedule(
    name: ChannelLoopName,
    action: () => Promise<void>,
  ): Promise<void> {
    const definition = channelWorkerLoopDefinitions(this.config).find(loop => loop.name === name);
    if (!definition || this.loopStates.has(name)) throw new ChannelDatabaseError('CHANNEL_WORKER_LOOP_INVALID');
    const { kind, intervalMs: everyMs, maxBackoffMs } = definition;
    const state: ChannelWorkerLoopState = {
      name,
      kind,
      intervalMs: everyMs,
      maxBackoffMs,
      inFlight: false,
      runs: 0,
      successes: 0,
      failures: 0,
      consecutiveFailures: 0,
      nextDelayMs: everyMs,
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastFailureAt: null,
      lastErrorCode: null,
    };
    this.loopStates.set(name, state);

    const warnThrottleMs = Math.min(60_000, Math.max(5_000, everyMs * 4));

    const run = (): Promise<void> => {
      if (!this.running || this.inFlight.has(name)) return Promise.resolve();
      state.inFlight = true;
      state.runs += 1;
      state.lastAttemptAt = new Date().toISOString();

      const pending = action()
        .then(() => {
          const previousFailures = state.consecutiveFailures;
          state.successes += 1;
          state.consecutiveFailures = 0;
          state.nextDelayMs = everyMs;
          state.lastSuccessAt = new Date().toISOString();
          this.nextWarningAt.delete(name);
          if (previousFailures > 0) {
            this.logger.log(JSON.stringify({
              event: 'channel_worker.loop_recovered',
              workerId: this.workerId,
              loop: name,
              previousFailures,
              nextIntervalMs: everyMs,
            }));
          }
        })
        .catch((error: unknown) => {
          const errorCode = channelDatabaseErrorCode(error);
          state.failures += 1;
          state.consecutiveFailures += 1;
          state.lastFailureAt = new Date().toISOString();
          state.lastErrorCode = errorCode;
          state.nextDelayMs = computeChannelLoopBackoffMs(everyMs, state.consecutiveFailures, kind);
          const now = Date.now();
          const nextAllowed = this.nextWarningAt.get(name) ?? 0;
          if (state.consecutiveFailures === 1 || now >= nextAllowed) {
            this.nextWarningAt.set(name, now + warnThrottleMs);
            this.logger.warn(JSON.stringify({
              event: 'channel_worker.loop_failed',
              workerId: this.workerId,
              loop: name,
              errorCode,
              consecutiveFailures: state.consecutiveFailures,
              nextRetryInMs: state.nextDelayMs,
            }));
          }
        })
        .finally(() => {
          state.inFlight = false;
          this.inFlight.delete(name);
          if (!this.running) return;
          const handle = setTimeout(() => {
            this.timers.delete(name);
            void run();
          }, state.nextDelayMs);
          this.timers.set(name, handle);
        });

      this.inFlight.set(name, pending);
      return pending;
    };

    return run();
  }
}
