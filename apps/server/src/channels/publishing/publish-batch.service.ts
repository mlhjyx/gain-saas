import { draftReference } from '../../content-evidence/content-evidence.service.js';
import { createHash } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { PoolClient } from 'pg';
import type { AppConfig } from '../../config/configuration.js';
import { EngineTokenSigner } from '../../service/engine-token.signer.js';
import { AuditService } from '../../shared/audit.service.js';
import { APP_CONFIG } from '../../shared/config.module.js';
import { IDEMPOTENCY_KEY_PATTERN } from '../../shared/idempotency.service.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { ChannelAccountsService } from '../accounts/channel-accounts.service.js';
import type { TikTokPublishSettings } from '../accounts/upload-post-account-client.js';
import { ChannelTenantWrite, type ActiveBinding, type ChannelWriteActor } from '../channel-tenant-write.service.js';
import { channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { ChannelReadinessService } from '../runtime/channel-readiness.service.js';
import { publishBatchError, publishBatchNotFound, publishingDisabled, rejectedAssets } from './publish-batch-errors.js';
import {
  normalizePublishBatch, providerTargetLimit, publishBatchLegacyRequestHashes, publishBatchRequestHash,
  publishContentType, PUBLISH_BATCH_POLICY, TIKTOK_PRIVACY_LEVELS, xOfficialLinkVerified,
  type BatchContentType, type PublishBatchPolicy, type NormalizedPublishBatch,
} from './publish-batch-policy.js';
import { normalizeWebsiteHost, xTextHasLink } from './publish-platform-contracts.js';
import {
  PublishBatchRepository, type BatchAccount, type BatchAsset, type FrozenPublishTarget,
} from './publish-batch.repository.js';

export interface TikTokTargetVerificationInput {
  readonly accountId: string;
  readonly authorizationId: string;
  readonly upstreamProfileUsername: string;
  readonly privacyLevel: string;
  readonly contentType: BatchContentType;
  readonly videoDurationMs: number | null;
}

export interface VerifiedTikTokTargetSettings {
  readonly authorizationId: string;
  readonly upstreamProfileUsername: string;
  readonly settings: TikTokPublishSettings;
}

function liveTikTokPrivacyOptions(settings: TikTokPublishSettings | null | undefined): readonly string[] | null {
  if (!settings || !Array.isArray(settings.privacyLevelOptions) || settings.privacyLevelOptions.length === 0) {
    return null;
  }
  const allowed = settings.privacyLevelOptions.filter(
    (level): level is string => typeof level === 'string' && (TIKTOK_PRIVACY_LEVELS as readonly string[]).includes(level),
  );
  return allowed.length > 0 ? allowed : null;
}

function assertTikTokLiveConstraints(
  target: Pick<TikTokTargetVerificationInput, 'privacyLevel' | 'contentType' | 'videoDurationMs'>,
  settings: TikTokPublishSettings,
): void {
  const allowedPrivacy = liveTikTokPrivacyOptions(settings);
  if (!allowedPrivacy) {
    throw publishBatchError(503, 'CHANNEL_PROVIDER_UNAVAILABLE', '无法读取当前 TikTok 账号的可用可见范围，请稍后重试');
  }
  if (!allowedPrivacy.includes(target.privacyLevel)) {
    throw publishBatchError(409, 'PUBLISH_SETTINGS_STALE', '当前 TikTok 账号不支持所选可见范围，请刷新发布设置后重新选择');
  }
  if (target.contentType === 'video'
    && typeof settings.maxVideoPostDurationSec === 'number'
    && Number.isSafeInteger(settings.maxVideoPostDurationSec)
    && settings.maxVideoPostDurationSec > 0
    && target.videoDurationMs !== null
    && target.videoDurationMs > settings.maxVideoPostDurationSec * 1_000) {
    throw publishBatchError(
      422,
      'PUBLISH_VIDEO_DURATION_INVALID',
      `视频时长超过当前 TikTok 账号允许的 ${settings.maxVideoPostDurationSec} 秒上限`,
    );
  }
}

function requestKey(value: unknown): string {
  if (value === undefined || value === '') {
    throw publishBatchError(400, 'IDEMPOTENCY_KEY_REQUIRED', '分发批次需要 Idempotency-Key');
  }
  if (typeof value !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw publishBatchError(400, 'IDEMPOTENCY_KEY_INVALID', '请提供 8–128 位的有效 Idempotency-Key');
  }
  return createHash('sha256').update(value).digest('hex');
}

@Injectable()
export class PublishBatchService {
  private readonly logger = new Logger(PublishBatchService.name);

  constructor(
    private readonly repository: PublishBatchRepository,
    private readonly tenantWrite: ChannelTenantWrite,
    private readonly readiness: ChannelReadinessService,
    @Inject(PUBLISH_BATCH_POLICY) private readonly policy: PublishBatchPolicy,
    @Optional() private readonly signer?: EngineTokenSigner,
    @Optional() @Inject(APP_CONFIG) private readonly appConfig?: AppConfig,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly channelAccounts?: ChannelAccountsService,
  ) {}

  async accept(actor: ChannelWriteActor, body: unknown, rawKey: unknown) {
    const keyHash = requestKey(rawKey);
    const intent = normalizePublishBatch(body, this.policy);
    const evidenceDraftId = draftReference(body);
    const hash = publishBatchRequestHash(intent);
    const withDraft = (base: string) =>
      evidenceDraftId ? createHash('sha256').update(base + ':' + evidenceDraftId).digest('hex') : base;
    const requestHash = withDraft(hash);
    const acceptedHashes = [
      requestHash,
      ...publishBatchLegacyRequestHashes(body, intent).map(withDraft),
    ];
    const early = this.replay(await this.read(() => this.repository.findByKey(actor.workspaceId, keyHash)), acceptedHashes);
    if (early) return this.hydrateBatchActors(actor.workspaceId, early);

    // Check storage outside the short database transaction. Existing receipts remain readable during an outage.
    try {
      await this.readiness.requirePublishingReady(actor.workspaceId);
    } catch (error) {
      const raced = this.replay(await this.read(() => this.repository.findByKey(actor.workspaceId, keyHash)), acceptedHashes);
      if (raced) return this.hydrateBatchActors(actor.workspaceId, raced);
      throw error;
    }

    // S-126：若已开启 X 官网链接渠道验证且正文含链接，在事务外读取空间已登记企业官网域名。
    const xText = typeof intent.platformOptions.x?.text === 'string' ? intent.platformOptions.x.text : intent.content.text;
    const xLinksEnabled = this.policy.linkEnabledProviders.includes('x') || xOfficialLinkVerified();
    const officialWebsiteHosts = xLinksEnabled && xTextHasLink(xText)
      ? await this.loadWorkspaceOfficialWebsiteHosts(actor)
      : [];

    // Phase 1：在短数据库事务内完成租户/成员/会话上下文、账号状态、素材与本地平台合同校验；
    // 无 TikTok 目标时直接单事务扣减配额并落库；含 TikTok 目标时释放事务后再在事务外实时查询账号 API。
    const phase1 = await this.tenantWrite.run(actor, async (client, binding) =>
      this.acceptInTransaction(
        client, binding, actor, keyHash, requestHash, acceptedHashes, intent, evidenceDraftId, officialWebsiteHosts, undefined,
      ), { requireAdmin: false, disabled: publishingDisabled });

    let created: { batch: Awaited<ReturnType<PublishBatchRepository['save']>>; replayed: boolean };
    if (phase1.kind === 'done') {
      created = phase1;
    } else {
      // 事务外实时调用现有账号 API 核验 TikTok 当前账号可见范围（按 profile 去重，失败关闭）。
      const verifiedTikTok = await this.verifyTikTokTargets(phase1.tiktokTargets);

      // Phase 2：重新进入短事务复核幂等、上下文、账号授权/profile 一致性、扣减配额并落库。
      const phase2 = await this.tenantWrite.run(actor, async (client, binding) =>
        this.acceptInTransaction(
          client, binding, actor, keyHash, requestHash, acceptedHashes, intent, evidenceDraftId, officialWebsiteHosts, verifiedTikTok,
        ), { requireAdmin: false, disabled: publishingDisabled });
      if (phase2.kind !== 'done') {
        throw publishBatchError(409, 'PUBLISH_SETTINGS_STALE', 'TikTok 账号发布设置已变化，请刷新后重试');
      }
      created = phase2;
    }

    if (!created.replayed) {
      await this.audit?.record({
        realm: 'tenant',
        actorId: actor.userId,
        workspaceId: actor.workspaceId,
        action: 'publish_batch.created',
        target: created.batch.batchId,
        detail: {
          taskCount: created.batch.summary.total,
          providers: [...new Set(created.batch.tasks.map((task) => task.provider))],
        },
      }, () => {
        this.logger.warn(`租户审计写入失败 action=publish_batch.created workspace=${actor.workspaceId} target=${created.batch.batchId}`);
      });
    }
    return this.hydrateBatchActors(actor.workspaceId, created.batch);
  }

  /**
   * 事务外通过现有账号 API 实时核验 TikTok 目标账号的可用可见范围与视频时长上限。
   * - 按 `upstreamProfileUsername` 去重，多目标共享同一上游 profile 仅发起一次外部查询；
   * - 任一账号上游不可用、需重连、返回空列表或不含所选可见范围时一律失败关闭，绝不默认公开。
   */
  async verifyTikTokTargets(
    targets: readonly TikTokTargetVerificationInput[],
  ): Promise<ReadonlyMap<string, VerifiedTikTokTargetSettings>> {
    if (!targets.length) return new Map();
    if (!this.channelAccounts) {
      throw publishBatchError(503, 'CHANNEL_PROVIDER_UNAVAILABLE', 'TikTok 账号发布设置校验服务暂不可用');
    }
    const profileRequests = new Map<string, Promise<TikTokPublishSettings>>();
    for (const target of targets) {
      if (!profileRequests.has(target.upstreamProfileUsername)) {
        profileRequests.set(
          target.upstreamProfileUsername,
          this.channelAccounts.readTikTokPublishSettings(target.upstreamProfileUsername),
        );
      }
    }
    const entries = await Promise.all(
      [...profileRequests.entries()].map(async ([profile, promise]) => [profile, await promise] as const),
    );
    const settingsByProfile = new Map<string, TikTokPublishSettings>(entries);

    const verified = new Map<string, VerifiedTikTokTargetSettings>();
    for (const target of targets) {
      const settings = settingsByProfile.get(target.upstreamProfileUsername);
      if (!settings) {
        throw publishBatchError(503, 'CHANNEL_PROVIDER_UNAVAILABLE', '无法读取当前 TikTok 账号发布设置，请稍后重试');
      }
      assertTikTokLiveConstraints(target, settings);
      verified.set(target.accountId, {
        authorizationId: target.authorizationId,
        upstreamProfileUsername: target.upstreamProfileUsername,
        settings,
      });
    }
    return verified;
  }

  async get(workspaceId: string, rawId: string) {
    const id = channelWorkspaceId(rawId);
    if (!id) throw publishBatchNotFound();
    const batch = await this.read(() => this.repository.get(workspaceId, id));
    if (!batch) throw publishBatchNotFound();
    return this.hydrateBatchActors(workspaceId, batch);
  }

  private async acceptInTransaction(
    client: PoolClient,
    binding: ActiveBinding,
    actor: ChannelWriteActor,
    keyHash: string,
    requestHash: string,
    acceptedHashes: readonly string[],
    intent: NormalizedPublishBatch,
    evidenceDraftId: string | undefined,
    officialWebsiteHosts: readonly string[],
    verifiedTikTokSettings: ReadonlyMap<string, VerifiedTikTokTargetSettings> | undefined,
  ): Promise<
    | { kind: 'done'; batch: Awaited<ReturnType<PublishBatchRepository['save']>>; replayed: boolean }
    | { kind: 'need_tiktok_settings'; tiktokTargets: readonly TikTokTargetVerificationInput[] }
  > {
    const existing = this.replay(await this.repository.findByKey(actor.workspaceId, keyHash, client), acceptedHashes);
    if (existing) return { kind: 'done', batch: existing, replayed: true };
    if (!binding.publishing_enabled) throw publishingDisabled();
    if (intent.targetAccountIds.length > this.policy.maximumTargets) {
      throw publishBatchError(422, 'PUBLISH_TARGETS_NOT_RELEASED', '发布批次的单批目标数超出上限');
    }

    const accounts = await this.repository.loadAccounts(client, actor.workspaceId, intent.targetAccountIds);
    if (accounts.length !== intent.targetAccountIds.length) throw publishBatchNotFound();
    const { rows: [space] } = await client.query<{ facebook_multi_page_enabled: boolean }>(`
      SELECT facebook_multi_page_enabled FROM channels.workspace_bindings WHERE workspace_id = $1
    `, [actor.workspaceId]);
    const multiPage = space?.facebook_multi_page_enabled === true;
    const counts = new Map<string, number>();
    for (const account of accounts) counts.set(account.provider, (counts.get(account.provider) ?? 0) + 1);
    for (const [provider, count] of counts) {
      const limit = providerTargetLimit(provider, multiPage);
      if (count > limit) {
        throw publishBatchError(422, 'PUBLISH_TARGETS_NOT_RELEASED',
          limit === 1 ? '当前平台仅开放单一目标' : '当前平台最多开放 ' + limit + ' 个目标');
      }
    }
    const platformAssets = intent.platformAssetIds;
    if (platformAssets && Object.keys(platformAssets).some((provider) => !counts.has(provider))) {
      throw rejectedAssets();
    }
    const assetIds = platformAssets
      ? [...new Set(Object.values(platformAssets).flat())]
      : intent.content.assetIds;
    const assets = await this.repository.loadAssets(client, actor.workspaceId, assetIds);
    if (assets.length !== assetIds.length) throw rejectedAssets();
    const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
    const targets = accounts.map((account) => {
      const targetAssetIds = platformAssets ? platformAssets[account.provider] ?? [] : intent.content.assetIds;
      const targetAssets = targetAssetIds.map((id) => {
        const found = assetsById.get(id);
        if (!found) throw rejectedAssets();
        return found;
      });
      return this.prepareTarget(account, intent, targetAssets, officialWebsiteHosts, verifiedTikTokSettings);
    });

    if (verifiedTikTokSettings === undefined) {
      const tiktokTargets = targets
        .filter((target) => target.provider === 'tiktok')
        .map((target): TikTokTargetVerificationInput => ({
          accountId: target.accountId,
          authorizationId: target.destination.authorizationId,
          upstreamProfileUsername: target.destination.upstreamProfileUsername,
          privacyLevel: typeof target.options.privacyLevel === 'string' ? target.options.privacyLevel : '',
          contentType: target.contentType,
          videoDurationMs: target.contentType === 'video' ? (target.assets[0]?.durationMs ?? null) : null,
        }));
      if (tiktokTargets.length > 0) {
        return { kind: 'need_tiktok_settings', tiktokTargets };
      }
    }

    if (typeof this.repository.reservePublishQuotas === 'function') {
      await this.repository.reservePublishQuotas(client, targets);
    }

    const batch = await this.repository.save(client, actor.workspaceId, {
      actorId: actor.userId, evidenceDraftId,
      keyHash,
      requestHash,
      intent,
      targets,
    });
    return { kind: 'done', batch, replayed: false };
  }

  private async hydrateBatchActors<T extends {
    actorId: string | null;
    tasks: Array<{ actorId: string | null; deletedBy: string | null; cancelledBy: string | null }>;
  }>(workspaceId: string, batch: T): Promise<T & { actorName: string | null }> {
    if (!this.prisma) return { ...batch, actorName: null };
    const ids = new Set<string>();
    if (batch.actorId) ids.add(batch.actorId);
    for (const task of batch.tasks) {
      if (task.actorId) ids.add(task.actorId);
      if (task.deletedBy) ids.add(task.deletedBy);
      if (task.cancelledBy) ids.add(task.cancelledBy);
    }
    if (!ids.size) return { ...batch, actorName: null };
    try {
      const memberships = await this.prisma.withWorkspace(workspaceId, (tx) => tx.membership.findMany({
        where: { workspaceId, userId: { in: [...ids] } },
        select: { userId: true, user: { select: { email: true } } },
      }));
      const names = new Map(memberships.map((m) => [m.userId, displayActorName(null, m.user.email)]));
      return {
        ...batch,
        actorName: batch.actorId ? (names.get(batch.actorId) ?? null) : null,
        tasks: batch.tasks.map((task) => ({
          ...task,
          actorName: task.actorId ? (names.get(task.actorId) ?? null) : null,
          deletedByName: task.deletedBy ? (names.get(task.deletedBy) ?? null) : null,
          cancelledByName: task.cancelledBy ? (names.get(task.cancelledBy) ?? null) : null,
        })),
      };
    } catch {
      return { ...batch, actorName: null };
    }
  }

  private prepareTarget(
    target: BatchAccount,
    intent: NormalizedPublishBatch,
    assets: readonly BatchAsset[],
    officialWebsiteHosts: readonly string[],
    verifiedTikTokSettings?: ReadonlyMap<string, VerifiedTikTokTargetSettings>,
  ): FrozenPublishTarget {
    const definition = this.policy.platforms.find(({ provider }) => provider === target.provider);
    if (!definition || !target.platform_enabled) {
      throw publishBatchError(422, 'CHANNEL_PLATFORM_DISABLED', '目标平台暂未开放分发');
    }
    if (target.status !== 'connected' || target.unbound_at || target.unbind_requested_at
      || target.risk_status === 'disabled' || target.health_status === 'unavailable'
      || target.authorization_status !== 'connected' || !target.authorization_id || !target.upstream_profile_username
      || !target.destination_ref_ciphertext?.startsWith('enc:v2:')) {
      throw publishBatchError(409, 'ACCOUNT_NOT_CONNECTED', '目标账号的渠道连接不可用');
    }
    if (target.execution_adapter !== definition.executionAdapter || target.capability_version !== definition.constraintVersion) {
      throw publishBatchError(503, 'CHANNEL_PUBLISH_CONTRACT_UNAVAILABLE', '目标账号的执行合同暂不可用');
    }
    const options = intent.platformOptions[target.provider] ?? {};
    const contentType = publishContentType(assets);
    const linksReleased = this.policy.linkEnabledProviders.includes(target.provider)
      || (target.provider === 'x' && xOfficialLinkVerified());
    const prepared = definition.prepare({
      text: intent.content.text,
      contentType,
      assets,
      options,
      linksReleased,
      ...(target.provider === 'x' ? { allowedOfficialWebsiteHosts: officialWebsiteHosts } : {}),
    });
    if (definition.provider === 'tiktok' && verifiedTikTokSettings !== undefined) {
      const verified = verifiedTikTokSettings.get(target.id);
      if (!verified
        || verified.authorizationId !== target.authorization_id
        || verified.upstreamProfileUsername !== target.upstream_profile_username) {
        throw publishBatchError(409, 'PUBLISH_SETTINGS_STALE', 'TikTok 账号授权状态已变化，请刷新发布设置后重试');
      }
      assertTikTokLiveConstraints(
        {
          privacyLevel: typeof prepared.options.privacyLevel === 'string' ? prepared.options.privacyLevel : '',
          contentType,
          videoDurationMs: contentType === 'video' ? (assets[0]?.durationMs ?? null) : null,
        },
        verified.settings,
      );
    }
    return {
      accountId: target.id,
      provider: definition.provider,
      executionAdapter: definition.executionAdapter,
      constraintVersion: definition.constraintVersion,
      text: prepared.text,
      contentType,
      assets,
      options: prepared.options,
      destination: {
        authorizationId: target.authorization_id,
        upstreamProfileUsername: target.upstream_profile_username,
        destinationRefCiphertext: target.destination_ref_ciphertext,
      },
    };
  }

  private async loadWorkspaceOfficialWebsiteHosts(actor: ChannelWriteActor): Promise<string[]> {
    if (!this.signer || !this.appConfig?.ENGINE_ORIGIN) return [];
    try {
      const token = await this.signer.mint({
        subjectId: actor.userId,
        workspaceId: actor.workspaceId,
        roles: ['saas-member'],
      });
      const response = await fetch(new URL('/api/v1/companies', this.appConfig.ENGINE_ORIGIN), {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status !== 200) return [];
      const payload = await response.json() as { data?: Array<{ website?: string | null }> };
      const rows = Array.isArray(payload?.data) ? payload.data : [];
      const hosts = rows
        .map((row) => normalizeWebsiteHost(row?.website))
        .filter((host): host is string => Boolean(host));
      return [...new Set(hosts)];
    } catch {
      this.logger.warn('读取工作空间企业官网域名失败，本次按无登记官网处理');
      return [];
    }
  }

  private replay(
    found: Awaited<ReturnType<PublishBatchRepository['findByKey']>>,
    acceptedHashes: readonly string[],
  ) {
    if (!found) return undefined;
    if (!acceptedHashes.includes(found.requestHash)) {
      throw publishBatchError(409, 'IDEMPOTENCY_KEY_REUSED', '同一 Idempotency-Key 已用于不同的分发批次内容');
    }
    return found.batch;
  }

  private async read<T>(query: () => Promise<T>): Promise<T> {
    try {
      return await query();
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('渠道发布批次读取失败 ' + channelDatabaseErrorCode(error));
      throw publishBatchError(503, 'CHANNEL_STORAGE_UNAVAILABLE', '渠道分发记录暂不可用');
    }
  }
}

export function displayActorName(name: string | null | undefined, email: string | null | undefined): string | null {
  const trimmedName = name?.trim();
  if (trimmedName) return trimmedName;
  const trimmedEmail = email?.trim();
  return trimmedEmail || null;
}
