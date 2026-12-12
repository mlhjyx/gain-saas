/**
 * v22 的 provider 约束替换按 `provider NOT IN` 文本识别，但既有基线在部分数据库
 * 上被 PostgreSQL 规范化为 `provider <> ALL (ARRAY[...])`，导致 Instagram 未纳入
 * 授权/执行器约束。本迁移按两种文本重新识别并一次性收紧，保留前向兼容。
 */
export const instagramProviderConstraintMigration = String.raw`
DO $$
DECLARE
  legacy_constraint text;
BEGIN
  SELECT conname INTO legacy_constraint
    FROM pg_constraint
   WHERE conrelid = 'channels.channel_accounts'::regclass
     AND contype = 'c'
     AND (pg_get_constraintdef(oid) LIKE '%provider NOT IN%'
       OR pg_get_constraintdef(oid) LIKE '%provider <> ALL%')
     AND pg_get_constraintdef(oid) NOT LIKE '%instagram%'
   LIMIT 1;
  IF legacy_constraint IS NOT NULL THEN
    EXECUTE format('ALTER TABLE channels.channel_accounts DROP CONSTRAINT %I', legacy_constraint);
    ALTER TABLE channels.channel_accounts
      ADD CONSTRAINT channel_accounts_provider_connection_check
      CHECK (provider NOT IN ('facebook', 'x', 'tiktok', 'instagram')
        OR (authorization_id IS NOT NULL AND execution_adapter IS NOT NULL)) NOT VALID;
    ALTER TABLE channels.channel_accounts VALIDATE CONSTRAINT channel_accounts_provider_connection_check;
  END IF;
END $$;
`;
