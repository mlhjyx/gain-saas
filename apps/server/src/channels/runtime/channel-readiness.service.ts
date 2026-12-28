import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import {
  ChannelDatabase,
  channelDatabaseErrorCode,
  type ChannelSchemaStatus,
} from '../persistence/channel-database.js';
import { ChannelRepository } from '../persistence/channel.repository.js';
import { p0PublishBatchPolicy } from '../publishing/publish-batch-policy.js';
import type { PublishExecutionRoute } from '../publishing/publish-execution.types.js';
import {
  buildChannelRuntimeManifest,
  type ChannelRuntimeManifest,
  type ChannelRuntimeServiceRole,
} from './channel-runtime-manifest.js';
import { ChannelPublishStorage, type ChannelStorageStatus } from './channel-publish-storage.js';
import {
  ChannelRuntimeRepository,
  type ChannelWorkerProcessView,
  type ChannelWorkspacesOverview,
  type ChatRuntimeQueueSnapshot,
  type CleanupQueueSnapshot,
  type PublishQueueSnapshot,
  type PublishSubmissionSnapshot,
  type WorkspacePersonalWhatsappState,
} from './channel-runtime.repository.js';

type WorkerReadinessState = 'missing' | 'ready' | 'stopped' | 'stale' | 'unavailable';

interface WorkerHeartbeatObservation {
  state: WorkerReadinessState | 'not_configured';
  lastHeartbeatAt: string | null;
  error?: 'CHANNEL_WORKER_UNAVAILABLE' | 'CHANNEL_WORKER_PROBE_TIMEOUT';
}

const WORKER_HEARTBEAT_PROBE_TIMEOUT_MS = 1_000;

export interface RouteReadinessView extends PublishExecutionRoute {
  state: 'missing' | 'ready' | 'stopped' | 'stale';
  liveProcesses: number;
  executionContract: 'ready' | 'missing';
}

function classifyWorkerState(
  latest: Awaited<ReturnType<ChannelRuntimeRepository['latestHeartbeat']>>,
): 'missing' | 'ready' | 'stopped' | 'stale' {
  if (!latest) return 'missing';
  if (latest.fresh) return 'ready';
  if (latest.stopped_at) return 'stopped';
  return 'stale';
}

function oldestTimestamp(values: Array<string | null | undefined>): {
  iso: string | null;
  ageSeconds: number | null;
} {
  let oldestMs: number | null = null;
  let oldestIso: string | null = null;
  for (const value of values) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (Number.isNaN(parsed)) continue;
    if (oldestMs === null || parsed < oldestMs) {
      oldestMs = parsed;
      oldestIso = value;
    }
  }
  if (oldestMs === null || oldestIso === null) return { iso: null, ageSeconds: null };
  return {
    iso: oldestIso,
    ageSeconds: Math.max(0, Math.floor((Date.now() - oldestMs) / 1000)),
  };
}

function schemaDegradedReasons(schema: ChannelSchemaStatus): string[] {
  if (schema.state === 'ready') return [];
  if (schema.state === 'not_configured') return ['CHANNEL_DB_NOT_CONFIGURED'];
  if (schema.state === 'unmigrated') return ['CHANNEL_DB_UNMIGRATED'];
  if (schema.state === 'incompatible') return ['CHANNEL_DB_SCHEMA_INCOMPATIBLE'];
  return ['CHANNEL_DB_UNREACHABLE'];
}

function workerDegradedReasons(state: WorkerReadinessState): string[] {
  if (state === 'ready') return [];
  if (state === 'stopped') return ['CHANNEL_WORKER_STOPPED'];
  if (state === 'stale') return ['CHANNEL_WORKER_STALE'];
  if (state === 'missing') return ['CHANNEL_WORKER_MISSING'];
  return ['CHANNEL_WORKER_UNAVAILABLE'];
}

function storageDegradedReasons(storage: ChannelStorageStatus): string[] {
  if (storage === 'ready') return [];
  if (storage === 'not_configured') return ['CHANNEL_STORAGE_NOT_CONFIGURED'];
  return ['CHANNEL_STORAGE_UNAVAILABLE'];
}

type WorkerSnapshot = {
  state: WorkerReadinessState;
  liveProcesses: number;
  workers: ChannelWorkerProcessView[];
};

// Chat claims are not routed by capability. One configured replica cannot vouch
// for another, and the bounded process list may not cover every live worker.
function workerCapability(worker: WorkerSnapshot, key: 'chatDeliveryReadyByConfig' | 'contentEvidenceConfigured') {
  const live = worker.workers.filter(item => item.state === 'ready');
  if (worker.state !== 'ready' || !live.length || live.length !== worker.liveProcesses) return null;
  if (live.some(item => item.capabilities?.[key] === false)) return false;
  return live.every(item => item.capabilities?.[key] === true) ? true : null;
}

function workerChatReasons(worker: WorkerSnapshot): string[] {
  const capability = workerCapability(worker, 'chatDeliveryReadyByConfig');
  if (capability === null) return ['CHANNEL_WORKER_CHAT_CAPABILITY_UNKNOWN'];
  return capability ? [] : ['CHANNEL_WORKER_CHAT_NOT_CONFIGURED'];
}

function contentEvidenceStatus(manifest: ChannelRuntimeManifest, worker: WorkerSnapshot) {
  const local = manifest.dependencies.contentEvidence;
  const workerConfigured = workerCapability(worker, 'contentEvidenceConfigured');
  return {
    ...local,
    workerConfigured,
    degradedReasons: [
      ...local.degradedReasons,
      ...(workerConfigured === null ? ['CHANNEL_WORKER_CONTENT_EVIDENCE_UNKNOWN'] : []),
      ...(workerConfigured === false ? ['CHANNEL_WORKER_CONTENT_EVIDENCE_NOT_CONFIGURED'] : []),
    ],
    serviceState: 'not_probed' as const,
  };
}

@Injectable()
export class ChannelReadinessService {
  private readonly logger = new Logger(ChannelReadinessService.name);
  private workerHeartbeatProbe: Promise<WorkerHeartbeatObservation> | undefined;

  constructor(
    private readonly database: ChannelDatabase,
    private readonly channelRepository: ChannelRepository,
    private readonly runtime: ChannelRuntimeRepository,
    private readonly storage: ChannelPublishStorage,
    @Inject(CHANNEL_CONFIG) private readonly config: ChannelConfig,
  ) {}

  async observeWorkerHeartbeat(): Promise<WorkerHeartbeatObservation> {
    if (!this.database.configured) return { state: 'not_configured', lastHeartbeatAt: null };
    if (this.workerHeartbeatProbe) return this.workerHeartbeatProbe;

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<WorkerHeartbeatObservation>(resolve => {
      timer = setTimeout(() => resolve({
        state: 'unavailable',
        lastHeartbeatAt: null,
        error: 'CHANNEL_WORKER_PROBE_TIMEOUT',
      }), WORKER_HEARTBEAT_PROBE_TIMEOUT_MS);
      timer.unref?.();
    });
    const heartbeat = Promise.resolve()
      .then(() => this.runtime.latestHeartbeat(this.config.worker.heartbeatMs * 3))
      .then((latest): WorkerHeartbeatObservation => ({
        state: classifyWorkerState(latest),
        lastHeartbeatAt: latest?.last_seen_at.toISOString() ?? null,
      }))
      .catch((): WorkerHeartbeatObservation => ({
        state: 'unavailable', lastHeartbeatAt: null, error: 'CHANNEL_WORKER_UNAVAILABLE',
      }))
      .finally(() => {
        clearTimeout(timer);
        // The pool can still be running the query after the probe's HTTP deadline.
        this.workerHeartbeatProbe = undefined;
      });
    this.workerHeartbeatProbe = Promise.race([heartbeat, deadline]);
    return this.workerHeartbeatProbe;
  }

  async inspect(workspaceId: string, options: { service?: ChannelRuntimeServiceRole } = {}) {
    const manifest = buildChannelRuntimeManifest(this.config, { service: options.service ?? 'web' });
    const [schema, storage] = await Promise.all([this.database.schemaStatus(), this.storage.check()]);
    const snapshot = schema.state === 'ready' ? await this.readWorkspaceState(workspaceId) : null;
    const worker = snapshot?.worker ?? {
      state: 'unavailable' as WorkerReadinessState,
      lastHeartbeatAt: null as string | null,
      liveProcesses: 0,
      staleProcesses: 0,
      latestWorkerId: null as string | null,
      workers: [] as ChannelWorkerProcessView[],
    };
    const publishWorker = snapshot?.publishWorker ?? {
      state: 'unavailable' as WorkerReadinessState,
      liveProcesses: 0,
      executionContract: 'unavailable' as 'ready' | 'missing' | 'unavailable',
      routes: [] as RouteReadinessView[],
    };
    const { executionContract } = publishWorker;
    const enabled = snapshot?.enabled ?? null;
    const publishingReady =
      enabled === true && worker.state === 'ready' && executionContract === 'ready' && storage === 'ready';

    const publishingReasons = [
      ...schemaDegradedReasons(schema),
      ...(enabled === false ? ['CHANNEL_PUBLISHING_DISABLED'] : []),
      ...workerDegradedReasons(worker.state),
      ...(executionContract !== 'ready' && enabled !== false ? ['CHANNEL_EXECUTION_CONTRACT_MISSING'] : []),
      ...(enabled === true ? storageDegradedReasons(storage) : []),
    ];

    const waState = snapshot?.personalWhatsApp ?? null;
    const waEnabled = waState?.enabled === true;
    const waProvisioned = waState?.provisioningState === 'active';
    const waReasons = [
      ...schemaDegradedReasons(schema),
      ...(!waEnabled ? ['CHANNEL_PERSONAL_WHATSAPP_DISABLED'] : []),
      ...(waEnabled && !waProvisioned ? ['CHANNEL_CHAT_NOT_PROVISIONED'] : []),
      ...workerDegradedReasons(worker.state),
      ...(waEnabled ? workerChatReasons(worker) : []),
    ];
    const waReady = waReasons.length === 0;
    const contentEvidence = contentEvidenceStatus(manifest, worker);

    const oldest = oldestTimestamp([
      snapshot?.queue.oldestPendingAt,
      snapshot?.chat.commands.oldestPendingAt,
      snapshot?.chat.deliveries.oldestPendingAt,
      snapshot?.chat.webhookReceipts.oldestPendingAt,
      snapshot?.chat.stagingOrphans.oldestPendingAt,
      snapshot?.cleanup.oldestPendingAt,
    ]);

    const degradedReasons = [...new Set([
      ...schemaDegradedReasons(schema),
      ...(schema.state === 'ready' ? workerDegradedReasons(worker.state) : []),
      ...(enabled === true && !publishingReady ? publishingReasons : []),
      ...(waEnabled && !waReady ? waReasons : []),
    ])];

    return {
      checkedAt: new Date().toISOString(),
      manifest,
      contentEvidence,
      schema,
      worker,
      publishing: {
        enabled,
        ready: publishingReady,
        readyForBoundContentByConfig: publishingReady && !contentEvidence.degradedReasons.length,
        executionContract,
        liveWorkers: publishWorker.liveProcesses,
        workerState: publishWorker.state,
        storage,
        enabledProviders: snapshot?.enabledProviders ?? [],
        routes: publishWorker.routes,
        queue: snapshot?.queue ?? null,
        actualSubmissions: snapshot?.actualSubmissions ?? null,
        degradedReasons: [...new Set(publishingReasons)],
      },
      personalWhatsApp: {
        enabled: waEnabled,
        ready: waReady,
        readyForBoundContentByConfig: waReady && !contentEvidence.degradedReasons.length,
        provisioningState: waState?.provisioningState ?? 'not_started',
        failureCode: waState?.failureCode ?? null,
        connectedAccounts: waState?.connectedAccounts ?? 0,
        activeDeviceSessions: waState?.activeDeviceSessions ?? 0,
        queue: snapshot?.chat ?? null,
        degradedReasons: [...new Set(waReasons)],
      },
      cleanup: {
        queue: snapshot?.cleanup ?? null,
      },
      overallOldestPendingAt: oldest.iso,
      overallOldestPendingAgeSeconds: oldest.ageSeconds,
      degradedReasons,
    };
  }

  async inspectRuntime(options: { service?: ChannelRuntimeServiceRole } = {}) {
    const manifest = buildChannelRuntimeManifest(this.config, { service: options.service ?? 'web' });
    const [schema, storage] = await Promise.all([this.database.schemaStatus(), this.storage.check()]);
    const snapshot = schema.state === 'ready' ? await this.readGlobalState() : null;
    const worker = snapshot?.worker ?? {
      state: 'unavailable' as WorkerReadinessState,
      lastHeartbeatAt: null as string | null,
      liveProcesses: 0,
      staleProcesses: 0,
      latestWorkerId: null as string | null,
      workers: [] as ChannelWorkerProcessView[],
    };

    const oldest = oldestTimestamp([
      snapshot?.publishQueue.oldestPendingAt,
      snapshot?.chat.commands.oldestPendingAt,
      snapshot?.chat.deliveries.oldestPendingAt,
      snapshot?.chat.webhookReceipts.oldestPendingAt,
      snapshot?.chat.stagingOrphans.oldestPendingAt,
      snapshot?.cleanup.oldestPendingAt,
    ]);

    const contentEvidence = contentEvidenceStatus(manifest, worker);
    const sharedReasons = [
      ...schemaDegradedReasons(schema),
      ...(schema.state === 'ready' ? workerDegradedReasons(worker.state) : []),
    ];
    const publishingEnabled = !!snapshot?.workspaces.publishingEnabled;
    const providers = Object.keys(snapshot?.workspaces.enabledProviderCounts ?? {});
    const missingContract = !providers.length || !!snapshot?.workspaces.publishingWithoutProvider
      || providers.some(provider => !snapshot?.routes.some(route =>
        route.provider === provider && route.executionContract === 'ready' && route.state === 'ready'));
    const publishingReasons = [
      ...sharedReasons,
      ...(!publishingEnabled ? ['CHANNEL_PUBLISHING_DISABLED'] : []),
      ...storageDegradedReasons(storage),
      ...(missingContract ? ['CHANNEL_EXECUTION_CONTRACT_MISSING'] : []),
    ];
    const waEnabled = !!snapshot?.workspaces.personalWhatsAppEnabled;
    const waReasons = [
      ...sharedReasons,
      ...(!waEnabled ? ['CHANNEL_PERSONAL_WHATSAPP_DISABLED'] : []),
      ...(snapshot && snapshot.workspaces.chatProvisionedActive !== snapshot.workspaces.personalWhatsAppEnabled
        ? ['CHANNEL_CHAT_NOT_PROVISIONED'] : []),
      ...workerChatReasons(worker),
    ];
    const degradedReasons = [...new Set([
      ...sharedReasons,
      ...(publishingEnabled ? publishingReasons : []),
      ...(waEnabled ? waReasons : []),
    ])];

    return {
      checkedAt: new Date().toISOString(),
      ready: degradedReasons.length === 0,
      manifest,
      contentEvidence,
      schema,
      storage,
      worker,
      workspaces: snapshot?.workspaces ?? null,
      personalWhatsApp: {
        enabled: waEnabled,
        ready: waReasons.length === 0,
        degradedReasons: waReasons,
      },
      publishing: {
        enabled: publishingEnabled,
        ready: publishingReasons.length === 0,
        degradedReasons: publishingReasons,
        storage,
        routes: snapshot?.routes ?? [],
        queue: snapshot?.publishQueue ?? null,
        actualSubmissions: snapshot?.actualSubmissions ?? null,
      },
      chat: snapshot?.chat ?? null,
      cleanup: snapshot?.cleanup ?? null,
      overallOldestPendingAt: oldest.iso,
      overallOldestPendingAgeSeconds: oldest.ageSeconds,
      degradedReasons,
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

  private async readWorkspaceState(workspaceId: string): Promise<{
    enabled: boolean;
    enabledProviders: string[];
    worker: {
      state: 'missing' | 'ready' | 'stopped' | 'stale';
      lastHeartbeatAt: string | null;
      liveProcesses: number;
      staleProcesses: number;
      latestWorkerId: string | null;
      workers: ChannelWorkerProcessView[];
    };
    publishWorker: {
      state: 'missing' | 'ready' | 'stopped' | 'stale';
      liveProcesses: number;
      executionContract: 'ready' | 'missing';
      routes: RouteReadinessView[];
    };
    queue: PublishQueueSnapshot;
    actualSubmissions: PublishSubmissionSnapshot;
    personalWhatsApp: WorkspacePersonalWhatsappState;
    chat: ChatRuntimeQueueSnapshot;
    cleanup: CleanupQueueSnapshot;
  } | null> {
    try {
      const freshnessMs = this.config.worker.heartbeatMs * 3;
      const providers = await this.channelRepository.enabledProviders(workspaceId);
      const routes: PublishExecutionRoute[] = providers.flatMap((provider) => {
        const definition = p0PublishBatchPolicy.platforms.find((item) => item.provider === provider);
        return definition ? [{
          provider: definition.provider,
          executionAdapter: definition.executionAdapter,
          capabilityVersion: definition.constraintVersion,
        }] : [];
      });
      const [latest, workers, workerStates, queue, actualSubmissions, personalWhatsApp, chat, cleanup] = await Promise.all([
        this.runtime.latestHeartbeat(freshnessMs),
        this.runtime.listWorkers(freshnessMs),
        Promise.all(routes.map(async (route) => ({
          ...route,
          ...(await this.runtime.getPublishWorkerState(route, freshnessMs)),
        }))),
        this.runtime.getQueueSnapshot(workspaceId),
        this.runtime.getPublishingSubmissionSnapshot(workspaceId),
        this.runtime.getWorkspacePersonalWhatsappState(workspaceId),
        this.runtime.getChatRuntimeSnapshot(workspaceId),
        this.runtime.getCleanupQueueSnapshot(workspaceId),
      ]);
      const state = classifyWorkerState(latest);
      const publishWorker = routes.length
        ? {
          state: workerStates.find((worker) => worker.state !== 'ready')?.state ?? 'ready' as const,
          liveProcesses: Math.min(...workerStates.map((worker) => worker.liveProcesses)),
          executionContract: routes.length === providers.length && workerStates.every((worker) => worker.executionContract === 'ready' && worker.state === 'ready')
            ? 'ready' as const : 'missing' as const,
          routes: workerStates,
        }
        : {
          state: 'missing' as const,
          liveProcesses: 0,
          executionContract: 'missing' as const,
          routes: [] as RouteReadinessView[],
        };
      return {
        enabled: providers.length > 0,
        enabledProviders: providers,
        worker: {
          state,
          lastHeartbeatAt: latest?.last_seen_at.toISOString() ?? null,
          liveProcesses: latest?.live_processes ?? 0,
          staleProcesses: latest?.stale_processes ?? 0,
          latestWorkerId: latest?.worker_id ?? null,
          workers,
        },
        publishWorker,
        queue,
        actualSubmissions,
        personalWhatsApp,
        chat,
        cleanup,
      };
    } catch (error) {
      this.logger.warn('渠道就绪数据读取失败 ' + channelDatabaseErrorCode(error));
      return null;
    }
  }

  private async readGlobalState(): Promise<{
    worker: {
      state: 'missing' | 'ready' | 'stopped' | 'stale';
      lastHeartbeatAt: string | null;
      liveProcesses: number;
      staleProcesses: number;
      latestWorkerId: string | null;
      workers: ChannelWorkerProcessView[];
    };
    workspaces: ChannelWorkspacesOverview;
    routes: RouteReadinessView[];
    publishQueue: PublishQueueSnapshot;
    actualSubmissions: PublishSubmissionSnapshot;
    chat: ChatRuntimeQueueSnapshot;
    cleanup: CleanupQueueSnapshot;
  } | null> {
    try {
      const freshnessMs = this.config.worker.heartbeatMs * 3;
      const allRoutes: PublishExecutionRoute[] = p0PublishBatchPolicy.platforms.map((platform) => ({
        provider: platform.provider,
        executionAdapter: platform.executionAdapter,
        capabilityVersion: platform.constraintVersion,
      }));
      const [latest, workers, workspaces, routes, publishQueue, actualSubmissions, chat, cleanup] = await Promise.all([
        this.runtime.latestHeartbeat(freshnessMs),
        this.runtime.listWorkers(freshnessMs),
        this.runtime.getWorkspacesOverview(),
        Promise.all(allRoutes.map(async (route) => ({
          ...route,
          ...(await this.runtime.getPublishWorkerState(route, freshnessMs)),
        }))),
        this.runtime.getQueueSnapshot(),
        this.runtime.getPublishingSubmissionSnapshot(),
        this.runtime.getChatRuntimeSnapshot(),
        this.runtime.getCleanupQueueSnapshot(),
      ]);
      return {
        worker: {
          state: classifyWorkerState(latest),
          lastHeartbeatAt: latest?.last_seen_at.toISOString() ?? null,
          liveProcesses: latest?.live_processes ?? 0,
          staleProcesses: latest?.stale_processes ?? 0,
          latestWorkerId: latest?.worker_id ?? null,
          workers,
        },
        workspaces,
        routes,
        publishQueue,
        actualSubmissions,
        chat,
        cleanup,
      };
    } catch (error) {
      this.logger.warn('渠道全局运行态读取失败 ' + channelDatabaseErrorCode(error));
      return null;
    }
  }
}
