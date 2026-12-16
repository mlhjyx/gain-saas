import { parsePiiKeyring } from '../../shared/pii-crypto.js';
import type { ChannelConfig } from '../channel-config.js';
import {
  PUBLISH_FORM_FLAG_ENV,
  PUBLISH_FORMS,
  publishFormEnabled,
  type PublishForm,
} from '../publishing/publish-batch-policy.js';
import type { PublishExecutionRoute } from '../publishing/publish-execution.types.js';

export type ChannelRuntimeServiceRole = 'channel-worker' | 'web' | 'check-cli';

export interface ChannelWorkerLoopDefinition {
  name: string;
  kind: 'heartbeat' | 'poll';
  intervalMs: number;
  maxBackoffMs: number;
  purpose: string;
  requires: readonly string[];
  requiresForBoundContent?: readonly ['contentEvidence'];
}

export interface ChannelRuntimeManifest {
  service: ChannelRuntimeServiceRole;
  pid: number;
  nodeVersion: string;
  startedAt: string | null;
  workerId: string | null;
  workerConfig: {
    pollMs: number;
    heartbeatMs: number;
    heartbeatFreshnessMs: number;
    stopTimeoutMs: number;
  };
  dependencies: {
    channelDatabase: { configured: boolean };
    mainAppDatabase: { configured: boolean };
    publishStorage: { configured: boolean; forcePathStyle: boolean; customEndpoint: boolean };
    uploadPost: { publishConfigured: boolean; accountCleanupConfigured: boolean; customBaseUrl: boolean };
    publishingCrypto: { configured: boolean };
    redis: { configured: boolean };
    chatwoot: { configured: boolean; callbackConfigured: boolean; frontendConfigured: boolean };
    personalWhatsapp: { bridgeConfigured: boolean; fingerprintKeyConfigured: boolean };
    engineDnc: { tokenConfigured: boolean; customOrigin: boolean };
    contentEvidence: {
      tokenConfigured: boolean;
      originValid: boolean;
      configured: boolean;
      degradedReasons: string[];
    };
  };
  capabilities: {
    publishForms: {
      configuredViaEnv: boolean;
      enabled: PublishForm[];
    };
    publishExecutionReadyByConfig: boolean;
    publishExecutionRoutes: PublishExecutionRoute[];
    chatDeliveryReadyByConfig: boolean;
    frozenProviders: readonly string[];
  };
  loops: ChannelWorkerLoopDefinition[];
}

export function computeChannelLoopMaxBackoffMs(baseMs: number, kind: 'heartbeat' | 'poll'): number {
  if (kind === 'heartbeat') return baseMs;
  return Math.max(baseMs * 4, Math.min(30_000, baseMs * 8));
}

export function computeChannelLoopBackoffMs(
  baseMs: number,
  consecutiveFailures: number,
  kind: 'heartbeat' | 'poll',
): number {
  if (consecutiveFailures <= 0) return baseMs;
  const maxBackoffMs = computeChannelLoopMaxBackoffMs(baseMs, kind);
  if (kind === 'heartbeat') return maxBackoffMs;
  const factor = 2 ** Math.min(consecutiveFailures, 4);
  return Math.min(maxBackoffMs, baseMs * factor);
}

export function channelWorkerLoopDefinitions(config: ChannelConfig) {
  const { pollMs, heartbeatMs } = config.worker;
  const pollMax = computeChannelLoopMaxBackoffMs(pollMs, 'poll');
  return [
    {
      name: 'heartbeat',
      kind: 'heartbeat',
      intervalMs: heartbeatMs,
      maxBackoffMs: computeChannelLoopMaxBackoffMs(heartbeatMs, 'heartbeat'),
      purpose: '上报 Worker 存活心跳与可执行分发合同路由',
      requires: ['channelDatabase'],
    },
    {
      name: 'leases',
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '回收过期的账号运行租约',
      requires: ['channelDatabase'],
    },
    {
      name: 'facebook-authorization-cleanup',
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '清理过期授权候选与撤销授权映射',
      requires: ['channelDatabase', 'uploadPost.accountCleanup'],
    },
    {
      name: 'publish-asset-cleanup',
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '回收待清理的私有发布素材对象',
      requires: ['channelDatabase', 'publishStorage'],
    },
    {
      name: 'channel-cleanup-requests',
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '拉取主库清理出箱并执行整空间/主体清理回执',
      requires: ['channelDatabase', 'mainAppDatabase'],
    },
    {
      name: 'publish-tasks',
      requiresForBoundContent: ['contentEvidence'],
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '恢复过期租约并按冻结执行合同领取与提交发布任务',
      requires: ['channelDatabase', 'mainAppDatabase', 'publishStorage', 'uploadPost.publish', 'publishingCrypto'],
    },
    {
      name: 'chat-staging-cleanup',
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '清理过期与失败遗留的聊天附件暂存对象',
      requires: ['channelDatabase', 'publishStorage'],
    },
    {
      name: 'chat-commands',
      requiresForBoundContent: ['contentEvidence'],
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '恢复过期命令租约并向 Chatwoot 投递已受理的回复命令',
      requires: ['channelDatabase', 'mainAppDatabase', 'chatwoot', 'engineDnc', 'publishingCrypto'],
    },
    {
      name: 'chat-deliveries',
      requiresForBoundContent: ['contentEvidence'],
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '恢复过期投递租约并向个人 WhatsApp 桥接提交设备投递',
      requires: ['channelDatabase', 'mainAppDatabase', 'chatwoot', 'personalWhatsapp', 'engineDnc', 'publishingCrypto'],
    },
    {
      name: 'chat-webhook-recovery',
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '按退避重试恢复未投影的 Chatwoot/WhatsApp 签名回调',
      requires: ['channelDatabase', 'mainAppDatabase', 'publishingCrypto'],
    },
    {
      name: 'post-engagement-sync',
      kind: 'poll',
      intervalMs: config.worker.engagementPollMs,
      maxBackoffMs: computeChannelLoopMaxBackoffMs(config.worker.engagementPollMs, 'poll'),
      purpose: '同步分发后的互动数据',
      requires: ['channelDatabase', 'uploadPost.publish'],
    },
    {
      name: 'personal-whatsapp-unbind-cleanup',
      kind: 'poll',
      intervalMs: pollMs,
      maxBackoffMs: pollMax,
      purpose: '恢复未完成的个人 WhatsApp 解绑',
      requires: ['channelDatabase', 'personalWhatsapp'],
    },
  ] as const satisfies readonly ChannelWorkerLoopDefinition[];
}

export type ChannelLoopName = ReturnType<typeof channelWorkerLoopDefinitions>[number]['name'];

function hasValidKeyring(config: ChannelConfig): boolean {
  try {
    return parsePiiKeyring(config.publishingCrypto.keyringJson, config.publishingCrypto.legacyKey) !== null;
  } catch {
    return false;
  }
}

function storageConfigured(config: ChannelConfig): boolean {
  const { bucket, accessKeyId, secretAccessKey } = config.publishingStorage;
  return Boolean(bucket) && Boolean(accessKeyId) === Boolean(secretAccessKey);
}

export function buildChannelRuntimeManifest(
  config: ChannelConfig,
  options: {
    service?: ChannelRuntimeServiceRole;
    workerId?: string | null;
    startedAt?: string | null;
    activePublishRoutes?: readonly PublishExecutionRoute[];
    env?: NodeJS.ProcessEnv;
  } = {},
): ChannelRuntimeManifest {
  const env = options.env ?? process.env;
  const cryptoConfigured = hasValidKeyring(config);
  const publishStorageConfigured = storageConfigured(config);
  const uploadPostPublishConfigured = Boolean(config.uploadPost.apiKey);
  const uploadPostAccountCleanupConfigured = Boolean(config.uploadPost.apiKey && config.uploadPost.returnUrl);
  const chatwootConfigured = Boolean(config.chatwoot.baseUrl && config.chatwoot.platformToken);
  const bridgeConfigured = Boolean(config.personalWhatsapp.bridgeUrl && config.personalWhatsapp.hmacSecret);
  const dncConfigured = Boolean(config.dnc.token);
  const tokenConfigured = (env.CONTENT_EVIDENCE_SERVICE_TOKEN?.trim().length ?? 0) >= 32;
  const endpoint = URL.parse(config.dnc.origin);
  const originValid = !!endpoint && ['http:', 'https:'].includes(endpoint.protocol)
    && !endpoint.username && !endpoint.password;
  const degradedReasons = [
    ...(!tokenConfigured ? ['CONTENT_EVIDENCE_TOKEN_MISSING_OR_INVALID'] : []),
    ...(!originValid ? ['CONTENT_EVIDENCE_ORIGIN_INVALID'] : []),
  ];
  const publishFormsEnvRaw = env[PUBLISH_FORM_FLAG_ENV];
  const configuredViaEnv = typeof publishFormsEnvRaw === 'string' && publishFormsEnvRaw.trim().length > 0;
  const enabledForms = PUBLISH_FORMS.filter((form) => publishFormEnabled(form));

  return {
    service: options.service ?? 'web',
    pid: process.pid,
    nodeVersion: process.version,
    startedAt: options.startedAt ?? null,
    workerId: options.workerId ?? null,
    workerConfig: {
      pollMs: config.worker.pollMs,
      heartbeatMs: config.worker.heartbeatMs,
      heartbeatFreshnessMs: config.worker.heartbeatMs * 3,
      stopTimeoutMs: config.worker.stopTimeoutMs,
    },
    dependencies: {
      channelDatabase: { configured: Boolean(config.CHANNEL_DATABASE_URL) },
      mainAppDatabase: { configured: config.submissionDatabaseConfigured },
      publishStorage: {
        configured: publishStorageConfigured,
        forcePathStyle: config.publishingStorage.forcePathStyle,
        customEndpoint: Boolean(config.publishingStorage.endpoint),
      },
      uploadPost: {
        publishConfigured: uploadPostPublishConfigured,
        accountCleanupConfigured: uploadPostAccountCleanupConfigured,
        customBaseUrl: config.uploadPost.baseUrl !== 'https://api.upload-post.com',
      },
      publishingCrypto: { configured: cryptoConfigured },
      redis: { configured: Boolean(config.redisUrl) },
      chatwoot: {
        configured: chatwootConfigured,
        callbackConfigured: Boolean(config.chatwoot.callbackUrl),
        frontendConfigured: Boolean(config.chatwoot.frontendUrl),
      },
      personalWhatsapp: {
        bridgeConfigured,
        fingerprintKeyConfigured: Boolean(config.personalWhatsapp.fingerprintKeyBase64),
      },
      engineDnc: {
        tokenConfigured: dncConfigured,
        customOrigin: config.dnc.origin !== 'http://127.0.0.1:3000',
      },
      contentEvidence: {
        tokenConfigured, originValid, configured: degradedReasons.length === 0, degradedReasons,
      },
    },
    capabilities: {
      publishForms: {
        configuredViaEnv,
        enabled: enabledForms,
      },
      publishExecutionReadyByConfig:
        Boolean(config.CHANNEL_DATABASE_URL)
        && config.submissionDatabaseConfigured
        && publishStorageConfigured
        && uploadPostPublishConfigured
        && cryptoConfigured,
      publishExecutionRoutes: options.activePublishRoutes ? [...options.activePublishRoutes] : [],
      chatDeliveryReadyByConfig:
        Boolean(config.CHANNEL_DATABASE_URL)
        && config.submissionDatabaseConfigured
        && chatwootConfigured
        && bridgeConfigured
        && dncConfigured
        && cryptoConfigured,
      frozenProviders: ['xiaohongshu'],
    },
    loops: [...channelWorkerLoopDefinitions(config)],
  };
}
