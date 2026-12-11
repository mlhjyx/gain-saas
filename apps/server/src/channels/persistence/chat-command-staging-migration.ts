/**
 * CH-23：聊天命令附件暂存清理债务。
 * 命令与附件本体复用 v12 的 chat_commands/chat_command_attachments；
 * 本迁移只增加命令事务前失败或删除失败时的可恢复清理队列。
 */
export const chatCommandStagingMigration = String.raw`
CREATE TABLE IF NOT EXISTS channels.chat_staging_orphans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  command_id uuid,
  object_key text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('transaction_failed', 'attachment_delete_failed', 'cleanup_retry')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  cleaned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chat_staging_orphans_queue_idx
  ON channels.chat_staging_orphans (next_attempt_at) WHERE cleaned_at IS NULL;

ALTER TABLE channels.chat_command_attachments
  ADD COLUMN IF NOT EXISTS object_key text;
`;
