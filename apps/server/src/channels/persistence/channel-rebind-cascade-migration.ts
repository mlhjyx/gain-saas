/**
 * 允许同工作空间重新绑定同一个人 WhatsApp 号码时，原子迁移历史会话归属账号：
 * 将 chat_platform_deliveries 对 chat_conversations 的复合外键升级为 ON UPDATE CASCADE，
 * 更新 chat_conversations.channel_account_id 时同步级联到 chat_platform_deliveries。
 */
export const channelRebindCascadeMigration = String.raw`
DO $$
DECLARE
  existing_def text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO existing_def
    FROM pg_constraint
   WHERE conrelid = 'channels.chat_platform_deliveries'::regclass
     AND conname = 'chat_platform_deliveries_conversation_channel_fk'
     AND contype = 'f';
  IF existing_def IS NULL OR existing_def NOT LIKE '%ON UPDATE CASCADE%' THEN
    ALTER TABLE channels.chat_platform_deliveries
      ADD CONSTRAINT chat_platform_deliveries_conversation_channel_cascade_fk
      FOREIGN KEY (workspace_id, conversation_id, channel_account_id)
      REFERENCES channels.chat_conversations (workspace_id, id, channel_account_id)
      ON UPDATE CASCADE NOT VALID;
    ALTER TABLE channels.chat_platform_deliveries
      VALIDATE CONSTRAINT chat_platform_deliveries_conversation_channel_cascade_fk;
    IF existing_def IS NOT NULL THEN
      ALTER TABLE channels.chat_platform_deliveries
        DROP CONSTRAINT chat_platform_deliveries_conversation_channel_fk;
    END IF;
    ALTER TABLE channels.chat_platform_deliveries
      RENAME CONSTRAINT chat_platform_deliveries_conversation_channel_cascade_fk
      TO chat_platform_deliveries_conversation_channel_fk;
  END IF;
END $$;
`;
