/** 只登记执行合同。工作空间是否开通由平台开关单独控制。 */
export const linkedinPlatformMigration = String.raw`
INSERT INTO channels.channel_provider_catalog (provider) VALUES ('linkedin');
INSERT INTO channels.publish_execution_contracts (provider, execution_adapter, capability_version)
VALUES ('linkedin', 'upload_post', 'linkedin-publish-v1');

ALTER TABLE channels.channel_accounts
  ADD CONSTRAINT channel_accounts_linkedin_authorization_check
  CHECK (provider <> 'linkedin' OR (authorization_id IS NOT NULL AND execution_adapter IS NOT NULL)) NOT VALID;
`;

export const validateLinkedinAuthorization = String.raw`
ALTER TABLE channels.channel_accounts VALIDATE CONSTRAINT channel_accounts_linkedin_authorization_check;
`;
