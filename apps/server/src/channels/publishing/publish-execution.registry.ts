import { Inject, Injectable, Logger } from '@nestjs/common';
import { parsePiiKeyring } from '../../shared/pii-crypto.js';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { UploadPostAccountClient } from '../accounts/upload-post-account-client.js';
import { FacebookPublishExecution } from './facebook-publish.execution.js';
import { InstagramPublishExecution } from './instagram-publish.execution.js';
import { LinkedInPublishExecution } from './linkedin-publish.execution.js';
import { TikTokPublishExecution } from './tiktok-publish.execution.js';
import { XPublishExecution } from './x-publish.execution.js';
import type { PublishExecution, PublishExecutionRoute } from './publish-execution.types.js';
import { UploadPostPublishClient } from './upload-post-publish-client.js';

function routeKey({ provider, executionAdapter, capabilityVersion }: PublishExecutionRoute): string {
  return [provider, executionAdapter, capabilityVersion].join('\0');
}

@Injectable()
export class PublishExecutionRegistry {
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
        const linkedin = new LinkedInPublishExecution(client, keys, accounts);
        this.executions.set(routeKey(linkedin.route), linkedin);
      }
    } catch {
      new Logger(PublishExecutionRegistry.name).warn('分发执行配置无效');
    }
  }

  routes(): readonly PublishExecutionRoute[] {
    return Array.from(this.executions.values(), ({ route }) => route);
  }

  find(route: PublishExecutionRoute): PublishExecution | undefined {
    return this.executions.get(routeKey(route));
  }
}
