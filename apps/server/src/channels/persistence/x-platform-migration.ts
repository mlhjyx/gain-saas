/** CH-16：登记 X 平台 provider 与 Upload-Post 执行合同。 */
export const xPlatformMigration = String.raw`
INSERT INTO channels.channel_provider_catalog (provider)
VALUES ('x')
ON CONFLICT (provider) DO NOTHING;

INSERT INTO channels.publish_execution_contracts (provider, execution_adapter, capability_version)
VALUES ('x', 'upload_post', 'x-publish-v1')
ON CONFLICT (provider, execution_adapter, capability_version) DO NOTHING;
`;
