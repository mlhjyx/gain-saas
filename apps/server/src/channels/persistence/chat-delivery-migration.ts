/**
 * CH-24：两级投递的耐久标记与设备投递关联。
 * - 命令：Chatwoot 接收后的 upstream_message_id / accepted 时间 / 未知结果时间。
 * - 设备投递：关联原命令、记录提交时的连接世代。
 */
export const chatDeliveryMigration = String.raw`
ALTER TABLE channels.chat_commands
  ADD COLUMN IF NOT EXISTS upstream_message_id bigint,
  ADD COLUMN IF NOT EXISTS accepted_at timestamptz,
  ADD COLUMN IF NOT EXISTS result_unknown_at timestamptz;

ALTER TABLE channels.chat_platform_deliveries
  ADD COLUMN IF NOT EXISTS command_id uuid,
  ADD COLUMN IF NOT EXISTS connection_generation bigint;

CREATE INDEX IF NOT EXISTS chat_platform_deliveries_command_idx
  ON channels.chat_platform_deliveries (workspace_id, command_id);
`;
