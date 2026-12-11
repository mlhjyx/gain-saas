/**
 * CH-R06：会话上下关联的并发版本。读取返回版本，写入按读取版本做条件更新。
 */
export const chatContextVersionMigration = String.raw`
ALTER TABLE channels.chat_context_links
  ADD COLUMN IF NOT EXISTS version bigint NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS channels.chat_context_revisions (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  conversation_id uuid NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, conversation_id)
);
`;
