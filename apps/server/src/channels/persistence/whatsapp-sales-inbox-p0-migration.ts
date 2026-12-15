/**
 * 渠道库迁移 v29：WhatsApp Sales Inbox P0（A1-A5）基础结构。
 * - 扩展既有聊天表（对端识别、最近消息元数据、来源归属、附件可用性、命令报价/模式字段）；
 * - 新增 5 张表：个人已读位置、逐件投递明细、对端多标识别名、手机手工补记、同号重绑连续性链；
 * - 全部新增列可空或带常量默认，所有新增 CHECK 约束先 NOT VALID 再 VALIDATE CONSTRAINT。
 */
export const whatsappSalesInboxP0Migration = String.raw`
ALTER TABLE channels.chat_participants
  ADD COLUMN IF NOT EXISTS push_name text,
  ADD COLUMN IF NOT EXISTS masked_identifier text,
  ADD COLUMN IF NOT EXISTS stable_short_code text,
  ADD COLUMN IF NOT EXISTS phone_fingerprint text,
  ADD COLUMN IF NOT EXISTS lid_identifier text,
  ADD COLUMN IF NOT EXISTS peer_hydrated_at timestamptz;

CREATE INDEX IF NOT EXISTS chat_participants_phone_fingerprint_idx
  ON channels.chat_participants (workspace_id, channel_account_id, phone_fingerprint)
  WHERE phone_fingerprint IS NOT NULL;

CREATE INDEX IF NOT EXISTS chat_participants_lid_identifier_idx
  ON channels.chat_participants (workspace_id, channel_account_id, lid_identifier)
  WHERE lid_identifier IS NOT NULL;

ALTER TABLE channels.chat_conversations
  ADD COLUMN IF NOT EXISTS primary_participant_id uuid,
  ADD COLUMN IF NOT EXISTS peer_push_name text,
  ADD COLUMN IF NOT EXISTS peer_masked_identifier text,
  ADD COLUMN IF NOT EXISTS peer_stable_short_code text,
  ADD COLUMN IF NOT EXISTS last_message_direction text,
  ADD COLUMN IF NOT EXISTS last_message_origin text,
  ADD COLUMN IF NOT EXISTS last_message_preview_cipher text,
  ADD COLUMN IF NOT EXISTS last_message_media_kind text,
  ADD COLUMN IF NOT EXISTS last_inbound_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_outbound_at timestamptz,
  ADD COLUMN IF NOT EXISTS has_delivery_issue boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS origin_channel_account_id uuid;

CREATE INDEX IF NOT EXISTS chat_conversations_last_msg_idx
  ON channels.chat_conversations (workspace_id, COALESCE(last_message_at, updated_at) DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS chat_conversations_delivery_parent_uniq
  ON channels.chat_conversations (workspace_id, id, channel_account_id);

ALTER TABLE channels.chat_messages
  ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS author_user_id text,
  ADD COLUMN IF NOT EXISTS command_id uuid,
  ADD COLUMN IF NOT EXISTS platform_message_id text,
  ADD COLUMN IF NOT EXISTS account_fingerprint text,
  ADD COLUMN IF NOT EXISTS connection_generation bigint,
  ADD COLUMN IF NOT EXISTS media_placeholder_json jsonb;

CREATE INDEX IF NOT EXISTS chat_messages_timeline_idx
  ON channels.chat_messages (workspace_id, conversation_id, COALESCE(sent_at, created_at) DESC, id DESC);

CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_platform_uniq
  ON channels.chat_messages (workspace_id, account_fingerprint, platform_message_id)
  WHERE account_fingerprint IS NOT NULL AND platform_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS chat_messages_command_idx
  ON channels.chat_messages (workspace_id, command_id)
  WHERE command_id IS NOT NULL;

ALTER TABLE channels.chat_attachments
  ADD COLUMN IF NOT EXISTS original_filename text,
  ADD COLUMN IF NOT EXISTS detected_mime_type text,
  ADD COLUMN IF NOT EXISTS media_category text,
  ADD COLUMN IF NOT EXISTS availability_status text NOT NULL DEFAULT 'available',
  ADD COLUMN IF NOT EXISTS failure_code text,
  ADD COLUMN IF NOT EXISTS retryable boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS platform_message_id text;

ALTER TABLE channels.chat_commands
  ADD COLUMN IF NOT EXISTS quote_dispatch_id uuid,
  ADD COLUMN IF NOT EXISTS quote_version_id uuid,
  ADD COLUMN IF NOT EXISTS reply_mode text NOT NULL DEFAULT 'standard',
  ADD COLUMN IF NOT EXISTS quoted_source_message_id uuid;

ALTER TABLE channels.chat_platform_deliveries
  ADD COLUMN IF NOT EXISTS planned_item_plan_json jsonb;

CREATE TABLE IF NOT EXISTS channels.chat_conversation_read_states (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  conversation_id uuid NOT NULL,
  user_id text NOT NULL,
  last_read_message_at timestamptz NOT NULL,
  last_read_message_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, conversation_id, user_id),
  FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES channels.chat_conversations (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS chat_conversation_read_states_user_idx
  ON channels.chat_conversation_read_states (workspace_id, user_id);

CREATE TABLE IF NOT EXISTS channels.chat_platform_delivery_items (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  delivery_id uuid NOT NULL,
  command_id uuid,
  item_index smallint NOT NULL,
  item_kind text NOT NULL,
  command_attachment_id uuid,
  filename text,
  mime_type text,
  sha256 text,
  status text NOT NULL,
  platform_message_id text,
  error_code text,
  submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, delivery_id, item_index),
  FOREIGN KEY (workspace_id, delivery_id)
    REFERENCES channels.chat_platform_deliveries (workspace_id, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS chat_platform_delivery_items_platform_msg_uniq
  ON channels.chat_platform_delivery_items (workspace_id, platform_message_id)
  WHERE platform_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS chat_platform_delivery_items_command_idx
  ON channels.chat_platform_delivery_items (workspace_id, command_id)
  WHERE command_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS channels.chat_conversation_peer_aliases (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  channel_account_id uuid NOT NULL,
  conversation_id uuid NOT NULL,
  alias_kind text NOT NULL,
  alias_value text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_account_id, alias_kind, alias_value),
  FOREIGN KEY (workspace_id, conversation_id, channel_account_id)
    REFERENCES channels.chat_conversations (workspace_id, id, channel_account_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS chat_conversation_peer_aliases_conversation_idx
  ON channels.chat_conversation_peer_aliases (workspace_id, conversation_id)
  WHERE active = true;

CREATE TABLE IF NOT EXISTS channels.chat_manual_notes (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  actor_user_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  summary_cipher text NOT NULL,
  reconciled_message_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES channels.chat_conversations (workspace_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS chat_manual_notes_conversation_idx
  ON channels.chat_manual_notes (workspace_id, conversation_id, occurred_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS channels.channel_account_rebind_links (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  previous_account_id uuid NOT NULL,
  current_account_id uuid NOT NULL,
  account_fingerprint text NOT NULL,
  proof_kind text NOT NULL DEFAULT 'verified_same_fingerprint',
  migrated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, previous_account_id),
  FOREIGN KEY (workspace_id, previous_account_id)
    REFERENCES channels.channel_accounts (workspace_id, id),
  FOREIGN KEY (workspace_id, current_account_id)
    REFERENCES channels.channel_accounts (workspace_id, id)
);

CREATE INDEX IF NOT EXISTS channel_account_rebind_links_current_idx
  ON channels.channel_account_rebind_links (workspace_id, current_account_id);

DO $$
DECLARE
  legacy_delivery_status_chk text;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chat_conversations_last_message_direction_chk'
       AND conrelid = 'channels.chat_conversations'::regclass
  ) THEN
    ALTER TABLE channels.chat_conversations
      ADD CONSTRAINT chat_conversations_last_message_direction_chk
      CHECK (last_message_direction IS NULL OR last_message_direction IN ('incoming', 'outgoing'))
      NOT VALID;
    ALTER TABLE channels.chat_conversations
      VALIDATE CONSTRAINT chat_conversations_last_message_direction_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chat_conversations_last_message_origin_chk'
       AND conrelid = 'channels.chat_conversations'::regclass
  ) THEN
    ALTER TABLE channels.chat_conversations
      ADD CONSTRAINT chat_conversations_last_message_origin_chk
      CHECK (last_message_origin IS NULL OR last_message_origin IN ('unknown', 'inbound_peer', 'saas_web', 'other_device', 'manual_phone_note'))
      NOT VALID;
    ALTER TABLE channels.chat_conversations
      VALIDATE CONSTRAINT chat_conversations_last_message_origin_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chat_messages_origin_chk'
       AND conrelid = 'channels.chat_messages'::regclass
  ) THEN
    ALTER TABLE channels.chat_messages
      ADD CONSTRAINT chat_messages_origin_chk
      CHECK (origin IN ('unknown', 'inbound_peer', 'saas_web', 'other_device'))
      NOT VALID;
    ALTER TABLE channels.chat_messages
      VALIDATE CONSTRAINT chat_messages_origin_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chat_attachments_availability_status_chk'
       AND conrelid = 'channels.chat_attachments'::regclass
  ) THEN
    ALTER TABLE channels.chat_attachments
      ADD CONSTRAINT chat_attachments_availability_status_chk
      CHECK (availability_status IN ('available', 'missing', 'download_failed', 'unsupported', 'oversize'))
      NOT VALID;
    ALTER TABLE channels.chat_attachments
      VALIDATE CONSTRAINT chat_attachments_availability_status_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chat_commands_reply_mode_chk'
       AND conrelid = 'channels.chat_commands'::regclass
  ) THEN
    ALTER TABLE channels.chat_commands
      ADD CONSTRAINT chat_commands_reply_mode_chk
      CHECK (reply_mode IN ('standard', 'clarification', 'evidence_draft', 'quote'))
      NOT VALID;
    ALTER TABLE channels.chat_commands
      VALIDATE CONSTRAINT chat_commands_reply_mode_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chat_platform_delivery_items_item_index_chk'
       AND conrelid = 'channels.chat_platform_delivery_items'::regclass
  ) THEN
    ALTER TABLE channels.chat_platform_delivery_items
      ADD CONSTRAINT chat_platform_delivery_items_item_index_chk
      CHECK (item_index >= 0)
      NOT VALID;
    ALTER TABLE channels.chat_platform_delivery_items
      VALIDATE CONSTRAINT chat_platform_delivery_items_item_index_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chat_platform_delivery_items_item_kind_chk'
       AND conrelid = 'channels.chat_platform_delivery_items'::regclass
  ) THEN
    ALTER TABLE channels.chat_platform_delivery_items
      ADD CONSTRAINT chat_platform_delivery_items_item_kind_chk
      CHECK (item_kind IN ('text', 'image', 'audio', 'video', 'document'))
      NOT VALID;
    ALTER TABLE channels.chat_platform_delivery_items
      VALIDATE CONSTRAINT chat_platform_delivery_items_item_kind_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'chat_platform_delivery_items_status_chk'
       AND conrelid = 'channels.chat_platform_delivery_items'::regclass
  ) THEN
    ALTER TABLE channels.chat_platform_delivery_items
      ADD CONSTRAINT chat_platform_delivery_items_status_chk
      CHECK (status IN ('queued', 'submitting', 'submitted', 'failed', 'result_unknown', 'not_attempted'))
      NOT VALID;
    ALTER TABLE channels.chat_platform_delivery_items
      VALIDATE CONSTRAINT chat_platform_delivery_items_status_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'channel_account_rebind_links_proof_kind_chk'
       AND conrelid = 'channels.channel_account_rebind_links'::regclass
  ) THEN
    ALTER TABLE channels.channel_account_rebind_links
      ADD CONSTRAINT channel_account_rebind_links_proof_kind_chk
      CHECK (proof_kind IN ('verified_same_fingerprint'))
      NOT VALID;
    ALTER TABLE channels.channel_account_rebind_links
      VALIDATE CONSTRAINT channel_account_rebind_links_proof_kind_chk;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'channel_account_rebind_links_distinct_accounts_chk'
       AND conrelid = 'channels.channel_account_rebind_links'::regclass
  ) THEN
    ALTER TABLE channels.channel_account_rebind_links
      ADD CONSTRAINT channel_account_rebind_links_distinct_accounts_chk
      CHECK (previous_account_id <> current_account_id)
      NOT VALID;
    ALTER TABLE channels.channel_account_rebind_links
      VALIDATE CONSTRAINT channel_account_rebind_links_distinct_accounts_chk;
  END IF;

  SELECT conname INTO legacy_delivery_status_chk
    FROM pg_constraint
   WHERE conrelid = 'channels.chat_platform_deliveries'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%submitted%'
     AND pg_get_constraintdef(oid) LIKE '%result_unknown%'
     AND pg_get_constraintdef(oid) NOT LIKE '%partially_submitted%'
   LIMIT 1;
  IF legacy_delivery_status_chk IS NOT NULL THEN
    ALTER TABLE channels.chat_platform_deliveries
      ADD CONSTRAINT chat_platform_deliveries_status_v29_chk
      CHECK (status IN ('queued', 'preparing', 'submitting', 'submitted', 'partially_submitted', 'failed', 'action_required', 'result_unknown'))
      NOT VALID;
    ALTER TABLE channels.chat_platform_deliveries
      VALIDATE CONSTRAINT chat_platform_deliveries_status_v29_chk;
    EXECUTE format('ALTER TABLE channels.chat_platform_deliveries DROP CONSTRAINT %I', legacy_delivery_status_chk);
  END IF;
END $$;
`;
