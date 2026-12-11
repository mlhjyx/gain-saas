/**
 * CH-25：会话与 GainOS/引擎资料的持久不透明引用。
 * 只保存引用与操作者，不复制客户/线索数据；资料删除不级联。
 */
export const chatContextLinkMigration = String.raw`
CREATE TABLE IF NOT EXISTS channels.chat_context_links (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  conversation_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('lead', 'customer')),
  reference_id text NOT NULL,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, conversation_id, kind),
  FOREIGN KEY (workspace_id, conversation_id)
    REFERENCES channels.chat_conversations (workspace_id, id) ON DELETE CASCADE
);
`;
