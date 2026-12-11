/**
 * CH-20：签名回调回执状态与共享收件箱读模型所需索引/映射列。
 * 只新增列与索引；聊天内容仍由 Chatwoot 持有，本地只存映射与必要的状态。
 */
export const chatReadModelMigration = String.raw`
ALTER TABLE channels.webhook_receipts
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'accepted'
    CHECK (status IN ('accepted', 'projected', 'ignored', 'failed')),
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  ADD COLUMN IF NOT EXISTS last_error_code text,
  ADD COLUMN IF NOT EXISTS connection_generation bigint,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE INDEX IF NOT EXISTS webhook_receipts_status_idx
  ON channels.webhook_receipts (status, updated_at);

ALTER TABLE channels.chat_conversations
  ADD COLUMN IF NOT EXISTS inbox_id bigint,
  ADD COLUMN IF NOT EXISTS last_message_at timestamptz;

CREATE INDEX IF NOT EXISTS chat_conversations_read_idx
  ON channels.chat_conversations (workspace_id, updated_at DESC, id);

ALTER TABLE channels.chat_messages
  ADD COLUMN IF NOT EXISTS sent_at timestamptz;

CREATE INDEX IF NOT EXISTS chat_messages_read_idx
  ON channels.chat_messages (workspace_id, conversation_id, created_at DESC, id);

ALTER TABLE channels.chat_attachments
  ADD COLUMN IF NOT EXISTS upstream_url_ciphertext text;

CREATE INDEX IF NOT EXISTS chat_attachments_read_idx
  ON channels.chat_attachments (workspace_id, message_id, chatwoot_attachment_id);
`;
