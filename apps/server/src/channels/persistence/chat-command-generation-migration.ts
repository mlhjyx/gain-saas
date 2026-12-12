/**
 * CH-R03：命令受理时记录当次连接世代，最终提交前与当前设备会话核对。
 */
export const chatCommandGenerationMigration = String.raw`
ALTER TABLE channels.chat_commands
  ADD COLUMN IF NOT EXISTS connection_generation bigint;
`;
