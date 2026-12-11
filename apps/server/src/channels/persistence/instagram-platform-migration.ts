/**
 * 登记 Instagram 平台 provider、Upload-Post 执行合同与账号约束。
 * provider 目录/合同使用 ON CONFLICT DO NOTHING，已存在时不会重复。
 */
export const instagramPlatformMigration = String.raw`
INSERT INTO channels.channel_provider_catalog (provider)
VALUES ('instagram')
ON CONFLICT (provider) DO NOTHING;

INSERT INTO channels.publish_execution_contracts (provider, execution_adapter, capability_version)
VALUES ('instagram', 'upload_post', 'instagram-publish-v1')
ON CONFLICT (provider, execution_adapter, capability_version) DO NOTHING;

DO $$
DECLARE
  legacy_constraint text;
BEGIN
  -- 基线约束只要求 facebook/x/tiktok 必须有授权与执行器；Instagram 同样经授权直绑账号，纳入同一约束。
  -- pg_get_constraintdef 会为枚举字面量补 ::text，因此按 provider NOT IN 前缀与 instagram 缺失识别。
  SELECT conname INTO legacy_constraint
    FROM pg_constraint
   WHERE conrelid = 'channels.channel_accounts'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%provider NOT IN%'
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
