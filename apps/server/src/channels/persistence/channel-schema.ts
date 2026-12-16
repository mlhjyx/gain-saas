import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { channelPublishingBaseline } from './publishing-baseline.js';
import { channelRuntimeBaseline } from './runtime-baseline.js';
import { accountLifecycleMigration } from './account-lifecycle-migration.js';
import { assetUploadMigration } from './asset-upload-migration.js';
import { publishBatchFreezeMigration } from './publish-batch-freeze-migration.js';
import { publishWorkerMigration } from './publish-worker-migration.js';
import { publishTaskReadMigration } from './publish-task-read-migration.js';
import { channelCleanupMigration } from './channel-cleanup-migration.js';
import { chatProvisioningMigration } from './chat-provisioning-migration.js';
import { chatCommandStagingMigration } from './chat-command-staging-migration.js';
import { chatCommandGenerationMigration } from './chat-command-generation-migration.js';
import { chatBuyerLeadMigration } from './chat-buyer-lead-migration.js';
import { chatContextVersionMigration } from './chat-context-version-migration.js';
import { chatWebhookRecoveryMigration } from './chat-webhook-recovery-migration.js';
import { chatContextLinkMigration } from './chat-context-link-migration.js';
import { chatDeliveryMigration } from './chat-delivery-migration.js';
import { chatReadModelMigration } from './chat-read-model-migration.js';
import { facebookMultiPageMigration } from './facebook-multi-page-migration.js';
import { instagramPlatformMigration } from './instagram-platform-migration.js';
import { instagramProviderConstraintMigration } from './instagram-provider-constraint-migration.js';
import { personalWhatsappMigration } from './personal-whatsapp-migration.js';
import { tiktokPlatformMigration } from './tiktok-platform-migration.js';
import { xPlatformMigration } from './x-platform-migration.js';
import { workspaceAssetPurgeMigration } from './workspace-asset-purge-migration.js';
import { postEngagementMigration } from './post-engagement-migration.js';
import { postTrendPointsMigration } from './post-trend-points-migration.js';
import { channelRebindCascadeMigration } from './channel-rebind-cascade-migration.js';
import { publishTaskDeletionMigration } from './publish-task-deletion-migration.js';
import { whatsappSalesInboxP0Migration } from './whatsapp-sales-inbox-p0-migration.js';
import { publishDraftsMigration } from './publish-drafts-migration.js';

export const channelMigrations = [
  {
    version: 1,
    sql: channelPublishingBaseline,
    checksum: createHash('sha256').update(channelPublishingBaseline).digest('hex'),
  },
  {
    version: 2,
    sql: channelRuntimeBaseline,
    checksum: createHash('sha256').update(channelRuntimeBaseline).digest('hex'),
  },
  {
    version: 3,
    sql: accountLifecycleMigration,
    checksum: createHash('sha256').update(accountLifecycleMigration).digest('hex'),
  },
  {
    version: 4,
    sql: assetUploadMigration,
    checksum: createHash('sha256').update(assetUploadMigration).digest('hex'),
  },
  {
    version: 5,
    sql: publishBatchFreezeMigration,
    checksum: createHash('sha256').update(publishBatchFreezeMigration).digest('hex'),
  },
  {
    version: 6,
    sql: publishWorkerMigration,
    checksum: createHash('sha256').update(publishWorkerMigration).digest('hex'),
  },
  {
    version: 7,
    sql: publishTaskReadMigration,
    checksum: createHash('sha256').update(publishTaskReadMigration).digest('hex'),
  },
  {
    version: 8,
    sql: channelCleanupMigration,
    checksum: createHash('sha256').update(channelCleanupMigration).digest('hex'),
  },
  {
    version: 9,
    sql: xPlatformMigration,
    checksum: createHash('sha256').update(xPlatformMigration).digest('hex'),
  },
  {
    version: 10,
    sql: tiktokPlatformMigration,
    checksum: createHash('sha256').update(tiktokPlatformMigration).digest('hex'),
  },
  {
    version: 11,
    sql: facebookMultiPageMigration,
    checksum: createHash('sha256').update(facebookMultiPageMigration).digest('hex'),
  },
  {
    version: 12,
    sql: chatProvisioningMigration,
    checksum: createHash('sha256').update(chatProvisioningMigration).digest('hex'),
  },
  {
    version: 13,
    sql: personalWhatsappMigration,
    checksum: createHash('sha256').update(personalWhatsappMigration).digest('hex'),
  },
  {
    version: 14,
    sql: chatReadModelMigration,
    checksum: createHash('sha256').update(chatReadModelMigration).digest('hex'),
  },
  {
    version: 15,
    sql: chatCommandStagingMigration,
    checksum: createHash('sha256').update(chatCommandStagingMigration).digest('hex'),
  },
  {
    version: 16,
    sql: chatDeliveryMigration,
    checksum: createHash('sha256').update(chatDeliveryMigration).digest('hex'),
  },
  {
    version: 17,
    sql: chatContextLinkMigration,
    checksum: createHash('sha256').update(chatContextLinkMigration).digest('hex'),
  },
  {
    version: 18,
    sql: chatCommandGenerationMigration,
    checksum: createHash('sha256').update(chatCommandGenerationMigration).digest('hex'),
  },
  {
    version: 19,
    sql: chatWebhookRecoveryMigration,
    checksum: createHash('sha256').update(chatWebhookRecoveryMigration).digest('hex'),
  },
  {
    version: 20,
    sql: chatContextVersionMigration,
    checksum: createHash('sha256').update(chatContextVersionMigration).digest('hex'),
  },
  {
    version: 21,
    sql: chatBuyerLeadMigration,
    checksum: createHash('sha256').update(chatBuyerLeadMigration).digest('hex'),
  },
  {
    version: 22,
    sql: instagramPlatformMigration,
    checksum: createHash('sha256').update(instagramPlatformMigration).digest('hex'),
  },
  {
    version: 23,
    sql: instagramProviderConstraintMigration,
    checksum: createHash('sha256').update(instagramProviderConstraintMigration).digest('hex'),
  },
  {
    version: 24,
    sql: workspaceAssetPurgeMigration,
    checksum: createHash('sha256').update(workspaceAssetPurgeMigration).digest('hex'),
  },
  {
    version: 25,
    sql: postEngagementMigration,
    checksum: createHash('sha256').update(postEngagementMigration).digest('hex'),
  },
  {
    version: 26,
    sql: postTrendPointsMigration,
    checksum: createHash('sha256').update(postTrendPointsMigration).digest('hex'),
  },
  {
    version: 27,
    sql: channelRebindCascadeMigration,
    checksum: createHash('sha256').update(channelRebindCascadeMigration).digest('hex'),
  },
  {
    version: 28,
    sql: publishTaskDeletionMigration,
    checksum: createHash('sha256').update(publishTaskDeletionMigration).digest('hex'),
  },
  {
    version: 29,
    sql: whatsappSalesInboxP0Migration,
    checksum: createHash('sha256').update(whatsappSalesInboxP0Migration).digest('hex'),
  },
  {
    version: 30,
    sql: publishDraftsMigration,
    checksum: createHash('sha256').update(publishDraftsMigration).digest('hex'),
  },
] as const;

export async function readAppliedChannelMigrations(executor: Pick<PoolClient, 'query'>) {
  const { rows } = await executor.query<{ version: number; checksum: string }>(
    'SELECT version, checksum FROM channels.schema_migrations ORDER BY version',
  );
  return new Map(rows.map(({ version, checksum }) => [version, checksum]));
}
