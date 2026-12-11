/** CH-17：登记 TikTok 平台 provider 与 Upload-Post 单图直发执行合同。 */
export const tiktokPlatformMigration = String.raw`
INSERT INTO channels.channel_provider_catalog (provider)
VALUES ('tiktok')
ON CONFLICT (provider) DO NOTHING;

INSERT INTO channels.publish_execution_contracts (provider, execution_adapter, capability_version)
VALUES ('tiktok', 'upload_post', 'tiktok-publish-v1')
ON CONFLICT (provider, execution_adapter, capability_version) DO NOTHING;
`;
