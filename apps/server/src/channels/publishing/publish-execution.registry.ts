import { Inject, Injectable, Logger } from '@nestjs/common';
import { decryptPii, parsePiiKeyring, type PiiKeyring } from '../../shared/pii-crypto.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { destinationPurpose } from '../accounts/channel-account.models.js';
import { accountPlatform } from '../accounts/account-platforms.js';
import { UploadPostAccountClient } from '../accounts/upload-post-account-client.js';
import { FacebookPublishExecution } from './facebook-publish.execution.js';
import { InstagramPublishExecution } from './instagram-publish.execution.js';
import { LinkedInPublishExecution } from './linkedin-publish.execution.js';
import { TikTokPublishExecution } from './tiktok-publish.execution.js';
import { XPublishExecution } from './x-publish.execution.js';
import { PublishPreparationError, type PublishExecution, type PublishExecutionRoute, type PublishWork } from './publish-execution.types.js';
import { isRecord, UploadPostPublishClient } from './upload-post-publish-client.js';

function routeKey({ provider, executionAdapter, capabilityVersion }: PublishExecutionRoute): string {
  return [provider, executionAdapter, capabilityVersion].join('\0');
}

@Injectable()
export class PublishExecutionRegistry {
  private readonly keyring?: PiiKeyring;
  private readonly accountClient?: UploadPostAccountClient;
  private readonly executions = new Map<string, PublishExecution>();

  constructor(@Inject(CHANNEL_CONFIG) { uploadPost, publishingCrypto }: ChannelConfig) {
    if (!uploadPost.apiKey) return;
    try {
      const keys = parsePiiKeyring(publishingCrypto.keyringJson, publishingCrypto.legacyKey);
      if (keys) {
        const client = new UploadPostPublishClient(uploadPost.baseUrl, uploadPost.apiKey);
        const facebook = new FacebookPublishExecution(client, keys);
        this.executions.set(routeKey(facebook.route), facebook);
        const x = new XPublishExecution(client, keys);
        this.executions.set(routeKey(x.route), x);
        const tiktok = new TikTokPublishExecution(client, keys);
        this.executions.set(routeKey(tiktok.route), tiktok);
        const instagram = new InstagramPublishExecution(client, keys);
        this.executions.set(routeKey(instagram.route), instagram);
        const accounts = new UploadPostAccountClient({ baseUrl: uploadPost.baseUrl, apiKey: uploadPost.apiKey });
        this.keyring = keys;
        this.accountClient = accounts;
        const linkedin = new LinkedInPublishExecution(client, keys, accounts);
        this.executions.set(routeKey(linkedin.route), linkedin);
      }
    } catch {
      new Logger(PublishExecutionRegistry.name).warn('分发执行配置无效');
    }
  }

  /** Upload-Post addresses direct accounts by profile. A replacement login must not receive a queued post. */
  async verifyFrozenTarget(work: PublishWork, signal: AbortSignal): Promise<void> {
    const frozen = work.frozenTarget;
    const provider = accountPlatform(work.provider).provider;
    if (!this.accountClient || !this.keyring || !isRecord(frozen)
      || typeof frozen.upstreamProfileUsername !== 'string' || typeof frozen.destinationRefCiphertext !== 'string') {
      throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
    }
    let ref: string;
    try {
      const value: unknown = JSON.parse(decryptPii(this.keyring, work.workspaceId,
        frozen.destinationRefCiphertext, destinationPurpose(provider)));
      if (!isRecord(value) || value.provider !== provider || typeof value.destinationRef !== 'string'
        || !value.destinationRef) throw new Error('INVALID_DESTINATION');
      ref = value.destinationRef;
    } catch {
      throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
    }
    const results = await this.accountClient.inspectBindings(frozen.upstreamProfileUsername, [provider], signal)
      .catch(() => { throw new PublishPreparationError('UPSTREAM_UNAVAILABLE', 'retryable'); });
    const result = results.get(provider);
    if (!result || result === 'unknown') throw new PublishPreparationError('UPSTREAM_UNAVAILABLE', 'retryable');
    if (typeof result === 'string' || !result.accountRefs.includes(ref)) {
      throw new PublishPreparationError('ACCOUNT_REAUTH_REQUIRED', 'action_required');
    }
  }

  routes(): readonly PublishExecutionRoute[] {
    return Array.from(this.executions.values(), ({ route }) => route);
  }

  find(route: PublishExecutionRoute): PublishExecution | undefined {
    return this.executions.get(routeKey(route));
  }
}
