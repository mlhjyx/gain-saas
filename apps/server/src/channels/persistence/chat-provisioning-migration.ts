/**
 * CH-18：P1 会话库、Chatwoot 空间映射与开通检查点。
 * 前向兼容：仅新增列/表；不触碰 P0 发布数据。
 */
export const chatProvisioningMigration = String.raw`
ALTER TABLE channels.workspace_bindings
  ADD COLUMN IF NOT EXISTS chatwoot_account_id bigint,
  ADD COLUMN IF NOT EXISTS chatwoot_user_id bigint,
  ADD COLUMN IF NOT EXISTS chatwoot_token_cipher text,
  ADD COLUMN IF NOT EXISTS chatwoot_webhook_id bigint,
  ADD COLUMN IF NOT EXISTS chatwoot_webhook_secret_cipher text,
  ADD COLUMN IF NOT EXISTS chatwoot_inbox_id bigint,
  ADD COLUMN IF NOT EXISTS chat_provisioning_state text NOT NULL DEFAULT 'not_started'
    CHECK (chat_provisioning_state IN ('not_started', 'provisioning', 'active', 'failed')),
  ADD COLUMN IF NOT EXISTS chat_failure_code text CHECK (chat_failure_code IS NULL OR chat_failure_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  ADD COLUMN IF NOT EXISTS chat_provisioning_claim_id uuid,
  ADD COLUMN IF NOT EXISTS chat_provisioning_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS chat_provisioning_updated_at timestamptz;

CREATE UNIQUE INDEX IF NOT EXISTS workspace_bindings_chatwoot_account_uniq
  ON channels.workspace_bindings (chatwoot_account_id) WHERE chatwoot_account_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS workspace_bindings_chatwoot_inbox_uniq
  ON channels.workspace_bindings (chatwoot_inbox_id) WHERE chatwoot_inbox_id IS NOT NULL;

ALTER TABLE channels.channel_accounts
  ADD COLUMN IF NOT EXISTS chatwoot_inbox_id bigint;
CREATE UNIQUE INDEX IF NOT EXISTS channel_accounts_chatwoot_inbox_uniq
  ON channels.channel_accounts (workspace_id, chatwoot_inbox_id) WHERE chatwoot_inbox_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS channels.chat_conversations (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  chatwoot_conversation_id bigint NOT NULL,
  status text NOT NULL,
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, chatwoot_conversation_id),
  FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES channels.channel_accounts (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS chat_conversations_channel_idx
  ON channels.chat_conversations (workspace_id, channel_account_id, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_delivery_parent_uniq
  ON channels.chat_conversations (workspace_id, id, channel_account_id);

CREATE TABLE IF NOT EXISTS channels.chat_messages (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  chatwoot_message_id bigint NOT NULL,
  direction text NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
  delivery_status text NOT NULL,
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, chatwoot_message_id),
  FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES channels.chat_conversations (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS chat_messages_conversation_idx
  ON channels.chat_messages (workspace_id, conversation_id, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_delivery_parent_uniq
  ON channels.chat_messages (workspace_id, id, conversation_id);

CREATE TABLE IF NOT EXISTS channels.chat_attachments (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL,
  message_id uuid NOT NULL,
  chatwoot_attachment_id bigint NOT NULL,
  mime_type text,
  file_size bigint CHECK (file_size IS NULL OR file_size >= 0),
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, chatwoot_attachment_id),
  FOREIGN KEY (workspace_id, message_id)
    REFERENCES channels.chat_messages (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS chat_attachments_message_idx
  ON channels.chat_attachments (workspace_id, message_id, created_at);

CREATE TABLE IF NOT EXISTS channels.chat_participants (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  chatwoot_contact_id bigint NOT NULL,
  participant_fingerprint text CHECK (participant_fingerprint IS NULL OR participant_fingerprint ~ '^[0-9a-f]{64}$'),
  identifier_cipher text,
  key_version integer,
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, chatwoot_contact_id),
  FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES channels.channel_accounts (workspace_id, id),
  CHECK ((identifier_cipher IS NULL AND key_version IS NULL) OR (identifier_cipher IS NOT NULL AND key_version IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS chat_participants_fingerprint_uniq
  ON channels.chat_participants (workspace_id, channel_account_id, participant_fingerprint)
  WHERE participant_fingerprint IS NOT NULL;

CREATE TABLE IF NOT EXISTS channels.chat_commands (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  actor_id text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  content_cipher text NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'accepted', 'failed', 'result_unknown')),
  lease_owner text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  submission_started_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  error_code text,
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, idempotency_key),
  FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES channels.chat_conversations (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS chat_commands_queue_idx ON channels.chat_commands (status, created_at);
CREATE INDEX IF NOT EXISTS chat_commands_conversation_idx
  ON channels.chat_commands (workspace_id, conversation_id, created_at DESC);

CREATE TABLE IF NOT EXISTS channels.chat_command_attachments (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL,
  command_id uuid NOT NULL,
  object_id uuid NOT NULL,
  position integer NOT NULL CHECK (position >= 0 AND position < 3),
  filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 120),
  mime_type text NOT NULL,
  byte_length bigint NOT NULL CHECK (byte_length > 0 AND byte_length <= 10485760),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  cleanup_status text NOT NULL DEFAULT 'staged'
    CHECK (cleanup_status IN ('staged', 'deleting', 'cleanup_required', 'deleted')),
  cleanup_attempt_count integer NOT NULL DEFAULT 0 CHECK (cleanup_attempt_count >= 0),
  cleanup_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, command_id, position),
  UNIQUE (workspace_id, object_id),
  FOREIGN KEY (workspace_id, command_id)
    REFERENCES channels.chat_commands (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS chat_command_attachments_command_idx
  ON channels.chat_command_attachments (workspace_id, command_id, position);
CREATE INDEX IF NOT EXISTS chat_command_attachments_cleanup_idx
  ON channels.chat_command_attachments (cleanup_status, updated_at) WHERE cleanup_status <> 'deleted';

CREATE TABLE IF NOT EXISTS channels.chat_platform_deliveries (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  message_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('chatwoot')),
  source_event_id text NOT NULL,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'preparing', 'submitting', 'submitted', 'failed', 'action_required', 'result_unknown')),
  lease_owner text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  submission_started_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  error_code text,
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, source, source_event_id),
  CONSTRAINT chat_platform_deliveries_conversation_channel_fk
    FOREIGN KEY (workspace_id, conversation_id, channel_account_id)
    REFERENCES channels.chat_conversations (workspace_id, id, channel_account_id),
  CONSTRAINT chat_platform_deliveries_message_conversation_fk
    FOREIGN KEY (workspace_id, message_id, conversation_id)
    REFERENCES channels.chat_messages (workspace_id, id, conversation_id)
);

CREATE INDEX IF NOT EXISTS chat_platform_deliveries_queue_idx
  ON channels.chat_platform_deliveries (status, created_at, id);
CREATE INDEX IF NOT EXISTS chat_platform_deliveries_channel_order_idx
  ON channels.chat_platform_deliveries (workspace_id, channel_account_id, created_at, id);

CREATE TABLE IF NOT EXISTS channels.conversation_links (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  chatwoot_conversation_id bigint NOT NULL,
  customer_ref text,
  lead_ref text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, chatwoot_conversation_id)
);

CREATE TABLE IF NOT EXISTS channels.personal_conversations (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  channel_id uuid NOT NULL,
  sender_identifier text NOT NULL,
  chatwoot_contact_id bigint NOT NULL,
  chatwoot_conversation_id bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_id, sender_identifier),
  FOREIGN KEY (workspace_id, channel_id) REFERENCES channels.channel_accounts (workspace_id, id)
);
`;
