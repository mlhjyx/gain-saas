/** Durable account authorization and revocation boundaries. */
export const accountLifecycleMigration = String.raw`
ALTER TABLE channels.platform_authorization_upstream_mappings
  ADD COLUMN profile_create_claim_id uuid,
  ADD COLUMN profile_create_started_at timestamptz,
  ADD COLUMN profile_ready_at timestamptz;

ALTER TABLE channels.platform_authorizations ADD COLUMN cleanup_claim_id uuid;
ALTER TABLE channels.channel_accounts ADD COLUMN unbind_requested_at timestamptz;

ALTER TABLE channels.platform_account_connection_attempts
  ADD COLUMN initiating_session_id text,
  ADD COLUMN reauthorize_account_id uuid,
  ADD CONSTRAINT platform_attempt_reauthorize_account_fk
    FOREIGN KEY (workspace_id, reauthorize_account_id, authorization_id)
    REFERENCES channels.channel_accounts (workspace_id, id, authorization_id) NOT VALID;

ALTER TABLE channels.platform_account_connection_attempts
  VALIDATE CONSTRAINT platform_attempt_reauthorize_account_fk;

CREATE INDEX platform_attempt_unused_expiry_idx
  ON channels.platform_account_connection_attempts (recovery_expires_at, workspace_id, authorization_id)
  WHERE reauthorize_account_id IS NULL;
`;
