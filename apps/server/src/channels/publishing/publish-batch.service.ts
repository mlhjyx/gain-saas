import { draftReference } from '../../content-evidence/content-evidence.service.js';
import { createHash } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { AppConfig } from '../../config/configuration.js';
import { EngineTokenSigner } from '../../service/engine-token.signer.js';
import { AuditService } from '../../shared/audit.service.js';
import { APP_CONFIG } from '../../shared/config.module.js';
import { IDEMPOTENCY_KEY_PATTERN } from '../../shared/idempotency.service.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { ChannelTenantWrite, type ChannelWriteActor } from '../channel-tenant-write.service.js';
import { channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { ChannelReadinessService } from '../runtime/channel-readiness.service.js';
import { publishBatchError, publishBatchNotFound, publishingDisabled, rejectedAssets } from './publish-batch-errors.js';
import {
  normalizePublishBatch, providerTargetLimit, publishBatchLegacyRequestHashes, publishBatchRequestHash,
  publishContentType, PUBLISH_BATCH_POLICY, xOfficialLinkVerified, type PublishBatchPolicy, type NormalizedPublishBatch,
} from './publish-batch-policy.js';
import { normalizeWebsiteHost, xTextHasLink } from './publish-platform-contracts.js';
import {
  PublishBatchRepository, type BatchAccount, type BatchAsset, type FrozenPublishTarget,
} from './publish-batch.repository.js';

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

    const created = await this.tenantWrite.run(actor, async (client, binding) => {
      const existing = this.replay(await this.repository.findByKey(actor.workspaceId, keyHash, client), acceptedHashes);
      if (existing) return { batch: existing, replayed: true };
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
        return this.prepareTarget(account, intent, targetAssets, officialWebsiteHosts);
      });

      const batch = await this.repository.save(client, actor.workspaceId, {
        actorId: actor.userId, evidenceDraftId,
        keyHash,
        requestHash,
        intent,
        targets,
      });
      return { batch, replayed: false };
    }, { requireAdmin: false, disabled: publishingDisabled });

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

  async get(workspaceId: string, rawId: string) {
    const id = channelWorkspaceId(rawId);
    if (!id) throw publishBatchNotFound();
    const batch = await this.read(() => this.repository.get(workspaceId, id));
    if (!batch) throw publishBatchNotFound();
    return this.hydrateBatchActors(workspaceId, batch);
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
