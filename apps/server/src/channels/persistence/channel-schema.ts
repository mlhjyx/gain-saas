import { leadWhatsappMigration } from './lead-whatsapp-migration.js';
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
import { linkedinPlatformMigration, validateLinkedinAuthorization } from './linkedin-platform-migration.js';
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
import {
  uploadPostProfileMigration,
  uploadPostProfileValidationMigration,
} from './upload-post-profile-migration.js';

import {
  validateWhatsappMessageIdentity,
  whatsappMessageIdentityMigration,
} from './whatsapp-message-identity-migration.js';

// Legacy messages have no provable original sender. Never infer one from mutable aliases.
const mediaRetryIdentityMigration = String.raw`
ALTER TABLE channels.chat_messages
  ADD COLUMN retry_sender_fp text;
ALTER TABLE channels.chat_messages
  ADD CONSTRAINT chat_messages_retry_sender_shape CHECK (retry_sender_fp ~ '^[0-9a-f]{64}$') NOT VALID;
`;

const validateMediaRetryIdentity = String.raw`
ALTER TABLE channels.chat_messages VALIDATE CONSTRAINT chat_messages_retry_sender_shape;
`;

const chatTranslationMigration = String.raw`
CREATE TABLE channels.chat_translation_requests (
  workspace_id text NOT NULL,
  request_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  actor_id text NOT NULL,
  fingerprint text NOT NULL,
  started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  CHECK (expires_at <= now() + interval '24 hours'),
  PRIMARY KEY (workspace_id, request_id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES channels.chat_conversations(workspace_id,id) ON DELETE CASCADE
);
CREATE TABLE channels.chat_message_translations (
  workspace_id text NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL,
  source_digest text NOT NULL CHECK (source_digest ~ '^[0-9a-f]{64}$'),
  target_language text NOT NULL,
  task_version text NOT NULL DEFAULT '1',
  part_index integer NOT NULL CHECK (part_index >= 0),
  state text NOT NULL CHECK (state IN ('pending','translated','failed')),
  ciphertext text,
  actor_id text NOT NULL,
  request_id uuid NOT NULL,
  started_at timestamptz NOT NULL,
  item_key integer NOT NULL CHECK (item_key BETWEEN 0 AND 9),
  batch_size integer NOT NULL CHECK (batch_size BETWEEN 1 AND 10),
  lease_until timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK ((state='translated') = (ciphertext IS NOT NULL)),
  CHECK (expires_at <= now() + interval '24 hours'),
  PRIMARY KEY (workspace_id,conversation_id,message_id,source_digest,target_language,task_version,part_index),
  FOREIGN KEY (workspace_id,message_id,conversation_id)
    REFERENCES channels.chat_messages(workspace_id,id,conversation_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id,conversation_id)
    REFERENCES channels.chat_conversations(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX chat_translation_expiry ON channels.chat_message_translations(expires_at);
CREATE INDEX chat_request_expiry ON channels.chat_translation_requests(expires_at);
REVOKE ALL ON channels.chat_message_translations, channels.chat_translation_requests FROM PUBLIC;
`;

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
  {
    version: 31,
    sql: mediaRetryIdentityMigration,
    checksum: createHash('sha256').update(mediaRetryIdentityMigration).digest('hex'),
  },
  {
    version: 32,
    sql: validateMediaRetryIdentity,
    checksum: createHash('sha256').update(validateMediaRetryIdentity).digest('hex'),
  },
  {
    version: 33,
    sql: chatTranslationMigration,
    checksum: createHash('sha256').update(chatTranslationMigration).digest('hex'),
  },
  {
    version: 34,
    sql: whatsappMessageIdentityMigration,
    checksum: createHash('sha256').update(whatsappMessageIdentityMigration).digest('hex'),
  },
  {
    version: 35,
    sql: validateWhatsappMessageIdentity,
    checksum: createHash('sha256').update(validateWhatsappMessageIdentity).digest('hex'),
  },
  {
    version: 36,
    sql: uploadPostProfileMigration,
    checksum: createHash('sha256').update(uploadPostProfileMigration).digest('hex'),
  },
  {
    version: 37,
    sql: uploadPostProfileValidationMigration,
    checksum: createHash('sha256').update(uploadPostProfileValidationMigration).digest('hex'),
  },
  {
    version: 38,
    sql: linkedinPlatformMigration,
    checksum: createHash('sha256').update(linkedinPlatformMigration).digest('hex'),
  },
  {
    version: 39,
    sql: validateLinkedinAuthorization,
    checksum: createHash('sha256').update(validateLinkedinAuthorization).digest('hex'),
  },
  {
    version: 40,
    sql: leadWhatsappMigration,
    checksum: createHash('sha256').update(leadWhatsappMigration).digest('hex'),
  },
] as const;

export async function readAppliedChannelMigrations(executor: Pick<PoolClient, 'query'>) {
  const { rows } = await executor.query<{ version: number; checksum: string }>(
    'SELECT version, checksum FROM channels.schema_migrations ORDER BY version',
  );
  return new Map(rows.map(({ version, checksum }) => [version, checksum]));
}
