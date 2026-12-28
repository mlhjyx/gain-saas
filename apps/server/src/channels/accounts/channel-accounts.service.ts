import { createHash } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { IDEMPOTENCY_KEY_PATTERN } from '../../shared/idempotency.service.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { PersonalWhatsappService } from '../whatsapp/personal-whatsapp.service.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { MAX_BATCH_TARGETS, providerTargetLimit } from '../publishing/publish-batch-policy.js';
import { AccountAccess, type AccountActor } from './account-access.service.js';
import { accountPlatform } from './account-platforms.js';
import {
  accountError, accountNotFound, accountStorageUnavailable, connectionExpired,
} from './channel-account-errors.js';
import { UploadPostBindingSync } from './upload-post-binding-sync.js';
import { accountFingerprint, destinationPurpose, selectedAccount } from './channel-account.models.js';
import { ChannelAccountsRepository } from './channel-accounts.repository.js';
import { ChannelAuthorizationCleanup } from './channel-authorization-cleanup.service.js';
import { ChannelConnectionsRepository, type AttemptRow, type SealedDestination } from './channel-connections.repository.js';
import {
  CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT, UploadPostAccountError, type DestinationCandidateResult,
  type DirectAccountResult, type TikTokPublishSettings, type UploadPostAccountClient,
} from './upload-post-account-client.js';

const attemptPath = '/api/channels/accounts/connection-attempts';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function resourceId(value: string): string {
  if (!uuid.test(value)) throw accountNotFound();
  return value.toLowerCase();
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function idempotencyKey(raw: string | undefined) {
  if (!raw) throw accountError(400, 'IDEMPOTENCY_KEY_REQUIRED', '请提供 Idempotency-Key');
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    throw accountError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key 必须是 8–128 位的字母、数字或 ._:-');
  }
  return digest(raw);
}

function optionalIdempotencyKey(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === '') return undefined;
  return idempotencyKey(raw);
}

function optionalExpectedResourceVersion(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const cleaned = typeof raw === 'string' ? raw.trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1') : raw;
  const parsed = typeof cleaned === 'number' ? cleaned : typeof cleaned === 'string' ? Number(cleaned) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw accountError(400, 'VALIDATION_ERROR', 'expectedResourceVersion 必须是正整数');
  }
  return parsed;
}

type AccountMutationGuard = {
  expectedResourceVersion?: unknown;
  idempotencyKey?: string;
};

function providerUnavailable() {
  return accountError(503, 'CHANNEL_PROVIDER_UNAVAILABLE', '渠道授权服务暂不可用');
}

@Injectable()
export class ChannelAccountsService {
  private readonly logger = new Logger(ChannelAccountsService.name);
  private readonly fingerprintKey: Buffer | null;

  constructor(
    private readonly access: AccountAccess,
    private readonly connections: ChannelConnectionsRepository,
    private readonly accounts: ChannelAccountsRepository,
    private readonly cleanup: ChannelAuthorizationCleanup,
    private readonly crypto: PiiCryptoService,
    private readonly database: ChannelDatabase,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
    @Inject(CHANNEL_UPLOAD_POST_ACCOUNT_CLIENT) private readonly provider: UploadPostAccountClient | null,
    private readonly whatsapp: PersonalWhatsappService,
    private readonly bindingSync: UploadPostBindingSync,
  ) {
    const configured = config.uploadPost.fingerprintKey ?? '';
    const key = Buffer.from(configured, 'base64');
    this.fingerprintKey = configured === key.toString('base64') && key.length === 32 ? key : null;
  }

  list(workspaceId: string) {
    return this.accounts.list(workspaceId);
  }

  async sync(actor: AccountActor) {
    const targets = await this.access.write(actor, null, client => this.bindingSync.targets(client, actor.workspaceId));
    const observations = await this.bindingSync.inspect(targets);
    return this.access.write(actor, null, client =>
      this.bindingSync.apply(client, actor.workspaceId, actor.userId, observations));
  }

  async start(actor: AccountActor, value: unknown, rawKey?: string) {
    if (typeof value !== 'string' || !/^[a-z][a-z0-9_-]{0,23}$/.test(value)) {
      throw accountError(400, 'CONNECTION_PROVIDER_INVALID', '请提供有效的渠道标识');
    }
    const platform = accountPlatform(value);
    const key = idempotencyKey(rawKey);
    const requestHash = digest(JSON.stringify({ provider: platform.provider }));
    const reserved = await this.access.write(actor, platform.provider, async (client) => {
      const attempt = await this.connections.reserve(client, actor, {
        provider: platform.provider, key, requestHash,
      });
      // Failing this check rolls the reservation back before any supplier side effect.
      if (!attempt.profile_ready && attempt.current && attempt.status === 'authorization_required') {
        this.requireProvider();
        this.requireFingerprintKey();
        this.crypto.requireKeyring();
      }
      const claimId = await this.connections.claimProfileCreation(client, actor, attempt);
      return { attempt, claimId };
    });

    const { attempt, claimId } = reserved;
    if (!claimId) return this.access.write(actor, platform.provider, async (client) => {
      const current = await this.connections.requireAttempt(client, actor, attempt.id);
      return this.publicAttempt(client, actor.workspaceId, current);
    });
    const provider = this.requireProvider();
    await this.callProvider(async () => {
      if (attempt.profile_creation_attempted && await provider.findProfile(attempt.upstream_profile_username) !== 'missing') return;
      await provider.createProfile(attempt.upstream_profile_username);
    });
    return this.access.write(actor, platform.provider, async (client) => {
      const current = await this.connections.requireAttempt(client, actor, attempt.id);
      const ready = await this.connections.recordReadyProfile(client, actor, current, claimId);
      return this.publicAttempt(client, actor.workspaceId, ready);
    });
  }

  async authorize(actor: AccountActor, rawId: string) {
    const attemptId = resourceId(rawId);
    const load = () => this.access.write(actor, null, async (client) => {
      const attempt = await this.connections.requireAttempt(client, actor, attemptId);
      await this.checkLinkedInAccess(client, actor.workspaceId, attempt.provider);
      if (!attempt.current || attempt.status !== 'authorization_required' || !this.activeAuthorization(attempt)) {
        throw connectionExpired();
      }
      if (!attempt.profile_ready) {
        throw accountError(409, 'CONNECTION_PROFILE_PENDING', '授权准备中，请使用原请求重试');
      }
      if (attempt.reauthorize_account_id) {
        await this.accounts.reauthorizable(client, actor.workspaceId, attempt.reauthorize_account_id);
      }
      return attempt;
    });
    const attempt = await load();
    const url = await this.callProvider(() => this.requireProvider().authorizationUrl(
      attempt.upstream_profile_username, attempt.id, attempt.provider,
    ));
    await load();
    return url;
  }

  attempt(actor: AccountActor, rawId: string, refresh = false) {
    return this.discover(actor, resourceId(rawId), refresh);
  }

  async select(actor: AccountActor, rawId: string, input: { snapshotVersion?: unknown; destinationIds?: unknown }, rawKey?: string) {
    const attemptId = resourceId(rawId);
    const key = idempotencyKey(rawKey);
    const { snapshotVersion, destinationIds } = input;
    if (typeof snapshotVersion !== 'number' || !Number.isSafeInteger(snapshotVersion) || snapshotVersion < 1
      || !Array.isArray(destinationIds) || destinationIds.length < 1 || destinationIds.length > MAX_BATCH_TARGETS
      || destinationIds.some((value) => typeof value !== 'string' || !uuid.test(value))) {
      throw accountError(422, 'CONNECTION_OPTIONS_INVALID', '请选择当前候选快照中的发布目标');
    }
    const ids = destinationIds.map((value) => (value as string).toLowerCase());
    if (new Set(ids).size !== ids.length) {
      throw accountError(422, 'CONNECTION_OPTIONS_INVALID', '发布目标重复');
    }
    const requestHash = digest(JSON.stringify({ attemptId, snapshotVersion, destinationIds: [...ids].sort() }));
    const inputSelection = { ids, snapshotVersion, key, requestHash };
    const selection = await this.access.write(actor, null, async (client) => {
      const attempt = await this.connections.requireAttempt(client, actor, attemptId);
      await this.checkLinkedInAccess(client, actor.workspaceId, attempt.provider);
      const multiPage = attempt.provider === 'facebook'
        && await this.connections.multiPageEnabled(client, actor.workspaceId);
      const limit = providerTargetLimit(attempt.provider, multiPage);
      if (ids.length > limit) {
        throw accountError(422, 'CONNECTION_OPTIONS_INVALID',
          limit === 1 ? '当前空间仅允许选择一个发布目标' : `当前空间最多选择 ${limit} 个发布目标`);
      }
      if ((attempt.provider === 'linkedin' || attempt.provider === 'facebook') && attempt.status === 'destination_selection_required'
        && attempt.current && attempt.authorization_status === 'pending' && Number(attempt.snapshot_version) === snapshotVersion) {
        return { checkProfile: attempt.upstream_profile_username, provider: accountPlatform(attempt.provider).provider };
      }
      return { selected: await this.connections.select(client, actor, attemptId, inputSelection) };
    });
    if (selection.checkProfile === undefined) return selection.selected;

    // 选页期间上游管理员可能改变钉选。事务外复查，写入时再校验快照、档案和候选指纹。
    const username = selection.checkProfile;
    const latest = await this.callProvider(() => this.requireProvider().destinationCandidates(username, selection.provider, undefined, true));
    const fingerprints = new Set(latest.kind === 'connected'
      ? latest.destinations.map((item) => this.fingerprint(selection.provider, item.destinationRef)) : []);
    return this.access.write(actor, selection.provider, (client) =>
      this.connections.select(client, actor, attemptId, inputSelection, { username, fingerprints }));
  }

  cancel(actor: AccountActor, rawId: string) {
    const attemptId = resourceId(rawId);
    return this.access.write(actor, null, async (client) => {
      const current = await this.connections.requireAttempt(client, actor, attemptId);
      return this.publicAttempt(client, actor.workspaceId, await this.connections.cancel(client, actor, current));
    }, false);
  }

  reauthorize(actor: AccountActor, rawId: string) {
    const accountId = resourceId(rawId);
    return this.access.write(actor, null, async (client) => {
      const account = await this.accounts.reauthorizable(client, actor.workspaceId, accountId);
      await this.checkLinkedInAccess(client, actor.workspaceId, account.provider);
      this.requireProvider();
      this.requireFingerprintKey();
      const attempt = await this.connections.reserveReauthorization(client, actor, {
        accountId,
        authorizationId: account.authorization_id,
        requestHash: digest(JSON.stringify({ accountId })),
      });
      if (!attempt.profile_ready) {
        throw accountError(409, 'ACCOUNT_NOT_CONNECTED', '上游档案已不存在，请先解除本地关联再连接');
      }
      return this.publicAttempt(client, actor.workspaceId, attempt);
    });
  }

  disable(actor: AccountActor, rawId: string, guard?: AccountMutationGuard) {
    const id = resourceId(rawId);
    const expectedResourceVersion = optionalExpectedResourceVersion(guard?.expectedResourceVersion);
    const key = optionalIdempotencyKey(guard?.idempotencyKey);
    const requestHash = digest(JSON.stringify({ op: 'disable', accountId: id, expectedResourceVersion: expectedResourceVersion ?? null }));
    return this.access.write(
      actor,
      null,
      (client) => this.accounts.disable(client, actor, id, { expectedResourceVersion, idempotencyKey: key, requestHash }),
      false,
    );
  }

  async unbind(actor: AccountActor, rawId: string, guard?: AccountMutationGuard) {
    const id = resourceId(rawId);
    const expectedResourceVersion = optionalExpectedResourceVersion(guard?.expectedResourceVersion);
    const key = optionalIdempotencyKey(guard?.idempotencyKey);
    const requestHash = digest(JSON.stringify({ op: 'unbind', accountId: id, expectedResourceVersion: expectedResourceVersion ?? null }));
    if ((await this.whatsapp.providerOf(actor.workspaceId, id)) === 'whatsapp') {
      return this.whatsapp.unbind(actor, id, { expectedResourceVersion, idempotencyKey: key, requestHash });
    }
    const prepared = await this.access.write(
      actor,
      null,
      (client) => this.accounts.prepareUnbind(client, actor, id, { expectedResourceVersion, idempotencyKey: key, requestHash }),
      false,
    );
    if (prepared.replayed) return prepared.snapshot;
    const account = prepared.account;
    if (!account.unbound_at) {
      try {
        await this.cleanup.runOne({ workspaceId: actor.workspaceId, authorizationId: account.authorization_id });
      } catch (error) {
        // The accepted unbind remains pending so the worker can recover the original cleanup.
        this.logger.warn('渠道解绑清理待恢复 ' + channelDatabaseErrorCode(error));
      }
    }
    return this.access.write(actor, null, (client) => selectedAccount(client, actor.workspaceId, id), false);
  }

  /**
   * TikTok 账号发布设置（只读，任意空间成员可查）：从当前空间已连接账号解析上游 profile，
   * 返回供应商允许的隐私枚举、时长上限与账号级互动开关；不返回 API key、原始响应或授权信息。
   */
  async tiktokSettings(actor: AccountActor, rawId: string) {
    const target = await this.tiktokSettingsTarget(actor.workspaceId, resourceId(rawId));
    const settings = await this.readTikTokPublishSettings(target.upstreamProfileUsername);
    return {
      provider: 'tiktok' as const,
      privacyLevelOptions: settings.privacyLevelOptions,
      disableComment: settings.disableComment,
      disableDuet: settings.disableDuet,
      disableStitch: settings.disableStitch,
      maxVideoPostDurationSec: settings.maxVideoPostDurationSec,
      commercialDisclosureOptions: settings.commercialDisclosureOptions,
      isAigcField: settings.isAigcField,
      refreshedAt: new Date().toISOString(),
    };
  }

  /**
   * 按已核验的上游 profile 实时读取 TikTok 发布设置（只读、不落库、失败关闭）。
   * 供账号设置查询接口与发布批次受理复核共用同一上游账号 API 与错误映射，绝不补公开默认值。
   */
  async readTikTokPublishSettings(upstreamProfileUsername: string): Promise<TikTokPublishSettings> {
    if (typeof upstreamProfileUsername !== 'string' || !upstreamProfileUsername.trim()) {
      throw accountError(409, 'ACCOUNT_NOT_CONNECTED', '该 TikTok 账号未连接或已失效，请重新授权');
    }
    const provider = this.requireProvider();
    try {
      return await provider.tiktokSettings(upstreamProfileUsername);
    } catch (error) {
      if (error instanceof UploadPostAccountError && error.code === 'TIKTOK_RECONNECT_REQUIRED') {
        throw accountError(409, 'TIKTOK_RECONNECT_REQUIRED', 'TikTok 授权需要重新连接');
      }
      throw providerUnavailable();
    }
  }

  private async tiktokSettingsTarget(workspaceId: string, accountId: string) {
    if (!this.database.configured) throw accountStorageUnavailable();
    try {
      const { rows: [target] } = await this.database.query<{
        provider: string;
        status: string;
        risk_status?: string | null;
        health_status?: string | null;
        platform_enabled?: boolean;
        unbound_at: Date | null;
        unbind_requested_at: Date | null;
        authorization_status: string | null;
        upstream_profile_username: string | null;
      }>(`
        SELECT account.provider, account.status, account.risk_status, account.health_status,
               account.unbound_at, account.unbind_requested_at,
               coalesce(flag.enabled, false) AS platform_enabled,
               authz.status AS authorization_status, mapping.upstream_profile_username
          FROM channels.channel_accounts AS account
          LEFT JOIN channels.platform_flags AS flag
            ON flag.workspace_id = account.workspace_id AND flag.provider = account.provider
          LEFT JOIN channels.platform_authorizations AS authz
            ON authz.workspace_id = account.workspace_id AND authz.id = account.authorization_id
          LEFT JOIN channels.platform_authorization_upstream_mappings AS mapping
            ON mapping.workspace_id = account.workspace_id AND mapping.authorization_id = account.authorization_id
           AND mapping.adapter = account.execution_adapter AND mapping.deleted_at IS NULL
         WHERE account.workspace_id = $1 AND account.id = $2
      `, [workspaceId, accountId]);
      if (!target) throw accountNotFound();
      if (target.provider !== 'tiktok') {
        throw accountError(422, 'CHANNEL_TIKTOK_SETTINGS_UNSUPPORTED', '仅支持查询 TikTok 账号的发布设置');
      }
      if (target.platform_enabled === false) {
        throw accountError(422, 'CHANNEL_PLATFORM_DISABLED', '目标平台暂未开放分发');
      }
      if (target.unbound_at || target.unbind_requested_at || target.status !== 'connected'
        || target.risk_status === 'disabled' || target.health_status === 'unavailable'
        || target.authorization_status !== 'connected' || !target.upstream_profile_username) {
        throw accountError(409, 'ACCOUNT_NOT_CONNECTED', '该 TikTok 账号未连接或已失效，请重新授权');
      }
      return { upstreamProfileUsername: target.upstream_profile_username };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      this.logger.warn('TikTok 发布设置账号读取失败 ' + channelDatabaseErrorCode(error));
      throw accountStorageUnavailable();
    }
  }

  private async discover(actor: AccountActor, attemptId: string, refresh: boolean): Promise<
    Awaited<ReturnType<ChannelAccountsService['publicAttempt']>> & { account?: Awaited<ReturnType<typeof selectedAccount>> }
  > {
    const take = await this.access.write(actor, null, async (client) => {
      const attempt = await this.connections.requireAttempt(client, actor, attemptId);
      await this.checkLinkedInAccess(client, actor.workspaceId, attempt.provider);
      if (refresh && (!attempt.recoverable || !this.activeAuthorization(attempt)
        || !['authorization_required', 'destination_selection_required'].includes(attempt.status))) {
        throw connectionExpired();
      }
      const shouldDiscover = attempt.profile_ready && this.activeAuthorization(attempt) &&
        (attempt.status === 'authorization_required' && attempt.current ||
          refresh && attempt.status === 'destination_selection_required' && attempt.recoverable);
      if (!shouldDiscover || (attempt.reauthorize_account_id && !refresh)) {
        return { data: await this.publicAttempt(client, actor.workspaceId, attempt) };
      }
      if (attempt.reauthorize_account_id) {
        const account = await this.accounts.reauthorizable(client, actor.workspaceId, attempt.reauthorize_account_id);
        if (account.authorization_id !== attempt.authorization_id) throw connectionExpired();
        return { discover: attempt, accountVersion: account.resource_version };
      }
      return { discover: attempt };
    });
    if (!take.discover) return take.data;

    const target = take.discover;
    const platform = accountPlatform(target.provider);
    const providerClient = this.requireProvider();
    const result = await this.callProvider<DestinationCandidateResult | DirectAccountResult>(
      () => platform.requiresDestination
        ? providerClient.destinationCandidates(target.upstream_profile_username, platform.provider, undefined, Boolean(target.reauthorize_account_id))
        : providerClient.directAccount(target.upstream_profile_username, platform.provider));

    return this.access.write(actor, platform.provider, async (client) => {
      const current = await this.connections.requireAttempt(client, actor, target.id);
      if (!current.recoverable || !this.activeAuthorization(current) || !current.profile_ready
        || current.upstream_profile_username !== target.upstream_profile_username) throw connectionExpired();
      if (current.resource_version !== target.resource_version) {
        if (!current.current || current.status === 'expired') throw connectionExpired();
        return this.publicAttempt(client, actor.workspaceId, current);
      }
      if (current.reauthorize_account_id) {
        if (!current.current) throw connectionExpired();
        const account = await this.accounts.reauthorizable(client, actor.workspaceId, current.reauthorize_account_id);
        if (account.authorization_id !== current.authorization_id || account.resource_version !== take.accountVersion) {
          throw connectionExpired();
        }
        if (result.kind === 'pending') return this.publicAttempt(client, actor.workspaceId, current);
        const verified = platform.requiresDestination
          ? ('destinations' in result
            && result.destinations.some((item) => this.fingerprint(platform.provider, item.destinationRef) === account.account_fingerprint))
          : ('accountRef' in result
            && this.fingerprint(platform.provider, result.accountRef) === account.account_fingerprint);
        const publicAccount = await this.accounts.recordReauthorization(client, actor, account, verified);
        if (verified) await this.connections.markConnected(client, actor.workspaceId, current.id);
        const fresh = await this.connections.requireAttempt(client, actor, current.id);
        return { ...await this.publicAttempt(client, actor.workspaceId, fresh), account: publicAccount };
      }

      if (result.kind === 'pending') return this.publicAttempt(client, actor.workspaceId, current);
      if (!platform.requiresDestination) {
        if (!('accountRef' in result)) {
          throw accountError(409, 'CONNECTION_OPTIONS_INVALID', '该授权未返回可用的发布账号');
        }
        const sealed = {
          displayName: result.displayName,
          fingerprint: this.fingerprint(platform.provider, result.accountRef),
          destinationRefCiphertext: this.crypto.encryptSecret(actor.workspaceId,
            JSON.stringify({ provider: platform.provider, destinationRef: result.accountRef }),
            destinationPurpose(platform.provider)).ciphertext,
        };
        const [bound] = await this.connections.bindDirectAccount(client, actor, current, sealed);
        const fresh = await this.connections.requireAttempt(client, actor, current.id);
        return { ...await this.publicAttempt(client, actor.workspaceId, fresh), account: bound.account };
      }
      const destinations = 'destinations' in result ? result.destinations : [];
      // 只有 Facebook 沿用既有的清除操作。LinkedIn 只读核验，绝不改动档案钉选。
      if (platform.provider === 'facebook') {
        await this.callProvider(() => providerClient.clearFacebookPage(target.upstream_profile_username));
      }
      if (!destinations.length) {
        throw accountError(409, 'NO_DESTINATIONS_AVAILABLE', '此授权没有可选择的发布目标');
      }
      const candidates: SealedDestination[] = destinations.map(({ displayName, destinationRef }) => ({
        display_name: displayName,
        fingerprint: this.fingerprint(platform.provider, destinationRef),
        destination_ref_ciphertext: this.crypto.encryptSecret(actor.workspaceId,
          JSON.stringify({ provider: platform.provider, destinationRef }),
          destinationPurpose(platform.provider)).ciphertext,
      }));
      const fresh = await this.connections.saveSnapshot(client, actor, current, candidates);
      return this.publicAttempt(client, actor.workspaceId, fresh);
    });
  }

  private async publicAttempt(client: PoolClient, workspaceId: string, attempt: AttemptRow) {
    const active = this.activeAuthorization(attempt) && attempt.current;
    const status = active || ['connected', 'expired', 'failed'].includes(attempt.status) ? attempt.status : 'expired';
    const platform = accountPlatform(attempt.provider);
    const profileShared = status === 'connected'
      && await this.connections.profileShared(client, workspaceId, attempt.authorization_id);
    return {
      id: attempt.id,
      provider: platform.provider,
      status,
      expiresAt: attempt.expires_at,
      resourceVersion: Number(attempt.resource_version),
      ...(attempt.error_code ? { errorCode: attempt.error_code } : {}),
      ...(attempt.reauthorize_account_id ? { accountId: attempt.reauthorize_account_id } : {}),
      ...(profileShared ? { profileShared: true } : {}),
      ...(status === 'authorization_required' ? { authorization: { path: attemptPath + '/' + attempt.id + '/authorize' } } : {}),
      ...(status === 'destination_selection_required' && platform.requiresDestination ? {
        snapshotVersion: Number(attempt.snapshot_version),
        destinations: await this.connections.candidates(client, workspaceId, attempt),
      } : {}),
    };
  }

  /** 通过 attempt/account 确定平台的入口只预检了“任一渠道启用”，不能借其他平台开关发起 LinkedIn 授权。 */
  private async checkLinkedInAccess(client: PoolClient, workspaceId: string, provider: string) {
    if (provider !== 'linkedin') return;
    const { rows: [flag] } = await client.query<{ enabled: boolean }>(
      "SELECT enabled FROM channels.platform_flags WHERE workspace_id = $1 AND provider = 'linkedin'", [workspaceId],
    );
    if (!flag?.enabled) throw accountError(409, 'CHANNEL_PLATFORM_DISABLED', '当前工作空间未启用 LinkedIn');
  }

  private activeAuthorization(attempt: AttemptRow) {
    return attempt.reauthorize_account_id
      ? ['connected', 'action_required'].includes(attempt.authorization_status)
      : attempt.authorization_status === 'pending';
  }

  private requireProvider(): UploadPostAccountClient {
    if (!this.provider) throw providerUnavailable();
    return this.provider;
  }

  private requireFingerprintKey() {
    if (!this.fingerprintKey) {
      throw accountError(503, 'CHANNEL_FINGERPRINT_NOT_CONFIGURED', '渠道指纹密钥未配置');
    }
    return this.fingerprintKey;
  }

  private fingerprint(provider: string, accountRef: string) {
    return accountFingerprint(this.requireFingerprintKey(), provider, accountRef);
  }

  private async callProvider<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof UploadPostAccountError && error.code === 'PROFILE_LIMIT_REACHED') {
        throw accountError(409, 'PROFILE_LIMIT_REACHED', '当前没有可用的渠道授权额度');
      }
      throw providerUnavailable();
    }
  }
}
