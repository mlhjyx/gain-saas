// Run with WhatsApp writers stopped. The channel migrator applies each version atomically.
export const whatsappMessageIdentityMigration = String.raw`
ALTER TABLE channels.chat_messages
  ADD COLUMN origin_channel_account_id uuid,
  ADD COLUMN content_digest text,
  ADD CONSTRAINT chat_messages_origin_account_fk
    FOREIGN KEY (workspace_id, origin_channel_account_id) REFERENCES channels.channel_accounts (workspace_id, id) NOT VALID,
  ADD CONSTRAINT chat_messages_content_digest_check CHECK (content_digest ~ '^[0-9a-f]{64}$') NOT VALID;

ALTER TABLE channels.chat_platform_deliveries
  ADD COLUMN origin_channel_account_id uuid,
  ADD COLUMN origin_account_fingerprint text,
  ADD CONSTRAINT chat_deliveries_origin_account_fk
    FOREIGN KEY (workspace_id, origin_channel_account_id) REFERENCES channels.channel_accounts (workspace_id, id) NOT VALID;

ALTER TABLE channels.chat_platform_delivery_items
  ADD COLUMN origin_channel_account_id uuid,
  ADD COLUMN origin_connection_generation bigint,
  ADD COLUMN origin_conversation_id uuid,
  ADD CONSTRAINT chat_items_origin_account_fk
    FOREIGN KEY (workspace_id, origin_channel_account_id) REFERENCES channels.channel_accounts (workspace_id, id) NOT VALID,
  ADD CONSTRAINT chat_items_origin_conversation_fk
    FOREIGN KEY (workspace_id, origin_conversation_id) REFERENCES channels.chat_conversations (workspace_id, id) NOT VALID;

-- Parent conversation is stable. A historic account association may have been cascaded.
UPDATE channels.chat_platform_delivery_items AS item
   SET origin_conversation_id = delivery.conversation_id,
       origin_connection_generation = delivery.connection_generation
  FROM channels.chat_platform_deliveries AS delivery
 WHERE item.workspace_id = delivery.workspace_id AND item.delivery_id = delivery.id;

CREATE UNIQUE INDEX chat_messages_platform_identity_uniq
  ON channels.chat_messages
     (workspace_id, origin_channel_account_id, connection_generation, conversation_id, direction, platform_message_id)
  WHERE origin_channel_account_id IS NOT NULL AND connection_generation IS NOT NULL AND platform_message_id IS NOT NULL;
CREATE UNIQUE INDEX chat_messages_platform_legacy_uniq
  ON channels.chat_messages (workspace_id, account_fingerprint, conversation_id, direction, platform_message_id)
  WHERE origin_channel_account_id IS NULL AND account_fingerprint IS NOT NULL AND platform_message_id IS NOT NULL;
CREATE INDEX chat_messages_platform_conversation_idx
  ON channels.chat_messages (workspace_id, conversation_id, direction, platform_message_id)
  WHERE platform_message_id IS NOT NULL;

CREATE UNIQUE INDEX chat_platform_delivery_items_platform_identity_uniq
  ON channels.chat_platform_delivery_items
     (workspace_id, origin_channel_account_id, origin_connection_generation, origin_conversation_id, platform_message_id)
  WHERE origin_channel_account_id IS NOT NULL AND origin_connection_generation IS NOT NULL
    AND origin_conversation_id IS NOT NULL AND platform_message_id IS NOT NULL;
CREATE UNIQUE INDEX chat_platform_delivery_items_platform_legacy_uniq
  ON channels.chat_platform_delivery_items
     (workspace_id, COALESCE(origin_conversation_id, '00000000-0000-0000-0000-000000000000'::uuid), platform_message_id)
  WHERE (origin_channel_account_id IS NULL OR origin_connection_generation IS NULL OR origin_conversation_id IS NULL)
    AND platform_message_id IS NOT NULL;

DROP INDEX channels.chat_messages_platform_uniq;
DROP INDEX channels.chat_platform_delivery_items_platform_msg_uniq;

ALTER TABLE channels.webhook_receipts
  ADD COLUMN upstream_write_started_at timestamptz,
  ADD COLUMN upstream_conversation_id bigint,
  ADD CONSTRAINT webhook_receipts_status_v34_check
    CHECK (status IN ('pending', 'processing', 'projected', 'ignored', 'failed', 'action_required')) NOT VALID,
  DROP CONSTRAINT webhook_receipts_status_check;
`;

export const validateWhatsappMessageIdentity = String.raw`
ALTER TABLE channels.chat_messages VALIDATE CONSTRAINT chat_messages_origin_account_fk;
ALTER TABLE channels.chat_messages VALIDATE CONSTRAINT chat_messages_content_digest_check;
ALTER TABLE channels.chat_platform_deliveries VALIDATE CONSTRAINT chat_deliveries_origin_account_fk;
ALTER TABLE channels.chat_platform_delivery_items VALIDATE CONSTRAINT chat_items_origin_account_fk;
ALTER TABLE channels.chat_platform_delivery_items VALIDATE CONSTRAINT chat_items_origin_conversation_fk;
ALTER TABLE channels.webhook_receipts VALIDATE CONSTRAINT webhook_receipts_status_v34_check;
`;
