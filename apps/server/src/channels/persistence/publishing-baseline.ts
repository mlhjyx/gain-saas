/** Empty GainOS channel store baseline. Changes to an applied migration require a new version. */
export const channelPublishingBaseline = String.raw`
CREATE TABLE channels.workspace_bindings (
  workspace_id text PRIMARY KEY CHECK (workspace_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('provisioning', 'active', 'disabled', 'failed')),
  publishing_enabled boolean NOT NULL DEFAULT false,
  personal_whatsapp_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE channels.channel_provider_catalog (
  provider text PRIMARY KEY
);

CREATE TABLE channels.publish_execution_contracts (
  provider text NOT NULL REFERENCES channels.channel_provider_catalog (provider),
  execution_adapter text NOT NULL,
  capability_version text NOT NULL,
  PRIMARY KEY (provider, execution_adapter, capability_version)
);

INSERT INTO channels.channel_provider_catalog (provider)
VALUES ('facebook');

INSERT INTO channels.publish_execution_contracts (provider, execution_adapter, capability_version)
VALUES ('facebook', 'upload_post', 'facebook-publish-v1');

CREATE TABLE channels.platform_flags (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  provider text NOT NULL REFERENCES channels.channel_provider_catalog (provider),
  enabled boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, provider)
);

CREATE TABLE channels.platform_authorizations (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  provider text NOT NULL,
  execution_adapter text NOT NULL,
  capability_version text NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'connected', 'action_required', 'cleanup_pending', 'revoked')),
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  revoked_at timestamptz,
  cleanup_started_at timestamptz,
  cleanup_completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, id, provider),
  UNIQUE (workspace_id, id, execution_adapter),
  UNIQUE (workspace_id, id, provider, execution_adapter),
  FOREIGN KEY (provider, execution_adapter, capability_version)
    REFERENCES channels.publish_execution_contracts (provider, execution_adapter, capability_version)
);

CREATE TABLE channels.platform_authorization_upstream_mappings (
  workspace_id text NOT NULL,
  authorization_id uuid NOT NULL,
  adapter text NOT NULL,
  upstream_profile_username text NOT NULL CHECK (upstream_profile_username ~ '^[a-z0-9][a-z0-9_-]{15,63}$'),
  upstream_authorization_ref_ciphertext text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id, authorization_id),
  UNIQUE (adapter, upstream_profile_username),
  FOREIGN KEY (workspace_id, authorization_id, adapter)
    REFERENCES channels.platform_authorizations (workspace_id, id, execution_adapter)
);

CREATE TABLE channels.platform_account_connection_attempts (
  workspace_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  authorization_id uuid NOT NULL,
  provider text NOT NULL,
  initiating_actor_id text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'authorization_required'
    CHECK (status IN ('authorization_required', 'destination_selection_required', 'connected', 'expired', 'cleanup_pending', 'failed')),
  snapshot_version bigint NOT NULL DEFAULT 0 CHECK (snapshot_version >= 0),
  expires_at timestamptz NOT NULL,
  recovery_expires_at timestamptz NOT NULL CHECK (recovery_expires_at >= expires_at),
  error_code text CHECK (error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, idempotency_key),
  FOREIGN KEY (workspace_id, authorization_id, provider)
    REFERENCES channels.platform_authorizations (workspace_id, id, provider)
);

CREATE INDEX platform_account_connection_attempts_authorization_idx
  ON channels.platform_account_connection_attempts (workspace_id, authorization_id);

CREATE TABLE channels.platform_authorization_destination_candidates (
  workspace_id text NOT NULL,
  authorization_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
  destination_ref_ciphertext text NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  fingerprint_key_version integer NOT NULL CHECK (fingerprint_key_version > 0),
  snapshot_version bigint NOT NULL CHECK (snapshot_version > 0),
  discovered_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at >= discovered_at),
  selected_at timestamptz,
  PRIMARY KEY (workspace_id, authorization_id, id),
  UNIQUE (workspace_id, authorization_id, snapshot_version, fingerprint),
  FOREIGN KEY (workspace_id, authorization_id)
    REFERENCES channels.platform_authorizations (workspace_id, id)
);

CREATE INDEX platform_authorization_candidates_expiry_idx
  ON channels.platform_authorization_destination_candidates (expires_at) WHERE selected_at IS NULL;

CREATE TABLE channels.channel_accounts (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  provider text NOT NULL REFERENCES channels.channel_provider_catalog (provider),
  authorization_id uuid,
  execution_adapter text,
  capability_version text,
  display_name text NOT NULL,
  config_ciphertext text,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'connected', 'disconnected', 'action_required', 'disabled')),
  risk_status text NOT NULL DEFAULT 'official'
    CHECK (risk_status IN ('official', 'non_official_risk', 'disabled')),
  health_status text NOT NULL DEFAULT 'healthy'
    CHECK (health_status IN ('healthy', 'degraded', 'unavailable')),
  account_fingerprint text CHECK (account_fingerprint ~ '^[0-9a-f]{64}$'),
  fingerprint_key_version integer CHECK (fingerprint_key_version > 0),
  unbound_at timestamptz,
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, id, execution_adapter),
  UNIQUE (workspace_id, id, provider, execution_adapter),
  UNIQUE (workspace_id, id, authorization_id),
  CHECK ((account_fingerprint IS NULL) = (fingerprint_key_version IS NULL)),
  CHECK ((execution_adapter IS NULL) = (capability_version IS NULL)),
  CHECK (provider NOT IN ('facebook', 'x', 'tiktok')
    OR (authorization_id IS NOT NULL AND execution_adapter IS NOT NULL)),
  FOREIGN KEY (provider, execution_adapter, capability_version)
    REFERENCES channels.publish_execution_contracts (provider, execution_adapter, capability_version),
  FOREIGN KEY (workspace_id, authorization_id, provider, execution_adapter)
    REFERENCES channels.platform_authorizations (workspace_id, id, provider, execution_adapter)
);

CREATE INDEX channel_accounts_workspace_created_idx
  ON channels.channel_accounts (workspace_id, created_at DESC, id);
CREATE INDEX channel_accounts_authorization_idx
  ON channels.channel_accounts (workspace_id, authorization_id);
CREATE UNIQUE INDEX channel_accounts_active_fingerprint_uniq
  ON channels.channel_accounts (provider, account_fingerprint)
  WHERE account_fingerprint IS NOT NULL AND unbound_at IS NULL;

CREATE TABLE channels.platform_account_upstream_mappings (
  workspace_id text NOT NULL,
  channel_account_id uuid NOT NULL,
  adapter text NOT NULL,
  upstream_profile_username text NOT NULL CHECK (upstream_profile_username ~ '^[a-z0-9][a-z0-9_-]{15,63}$'),
  upstream_account_ref_ciphertext text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id, channel_account_id),
  UNIQUE (adapter, upstream_profile_username),
  FOREIGN KEY (workspace_id, channel_account_id, adapter)
    REFERENCES channels.channel_accounts (workspace_id, id, execution_adapter)
);

CREATE TABLE channels.platform_account_destination_mappings (
  workspace_id text NOT NULL,
  channel_account_id uuid NOT NULL,
  authorization_id uuid NOT NULL,
  destination_ref_ciphertext text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id, channel_account_id),
  FOREIGN KEY (workspace_id, channel_account_id, authorization_id)
    REFERENCES channels.channel_accounts (workspace_id, id, authorization_id),
  FOREIGN KEY (workspace_id, authorization_id)
    REFERENCES channels.platform_authorizations (workspace_id, id)
);

CREATE INDEX platform_account_destinations_authorization_idx
  ON channels.platform_account_destination_mappings (workspace_id, authorization_id);

CREATE TABLE channels.publish_assets (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  object_id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('image', 'video')),
  declared_mime_type text NOT NULL CHECK (declared_mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'video/mp4')),
  actual_mime_type text,
  declared_size bigint NOT NULL CHECK (declared_size > 0),
  actual_size bigint CHECK (actual_size >= 0),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  actual_sha256 text CHECK (actual_sha256 ~ '^[0-9a-f]{64}$'),
  width integer CHECK (width > 0),
  height integer CHECK (height > 0),
  duration_ms bigint CHECK (duration_ms >= 0),
  status text NOT NULL DEFAULT 'pending_upload'
    CHECK (status IN ('pending_upload', 'uploaded', 'verified', 'rejected', 'deleted')),
  cleanup_required boolean NOT NULL DEFAULT false,
  cleanup_error_code text CHECK (cleanup_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  retained_until timestamptz,
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, object_id)
);

CREATE INDEX publish_assets_workspace_status_idx
  ON channels.publish_assets (workspace_id, status, created_at, id);

CREATE TABLE channels.publish_batches (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_id text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  content jsonb NOT NULL,
  platform_options jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'succeeded', 'partially_succeeded', 'failed', 'cancelled', 'result_unknown')),
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE INDEX publish_batches_workspace_created_idx
  ON channels.publish_batches (workspace_id, created_at DESC, id);

CREATE TABLE channels.publish_tasks (
  workspace_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  batch_id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  provider text NOT NULL,
  execution_adapter text NOT NULL,
  constraint_version text NOT NULL,
  actor_id text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  content_type text NOT NULL CHECK (content_type IN ('text', 'photos', 'video')),
  title text NOT NULL,
  body text NOT NULL,
  platform_options jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'preparing', 'uploading', 'submitting', 'succeeded', 'failed', 'action_required', 'result_unknown', 'cancelled')),
  progress_stage text NOT NULL DEFAULT 'queued'
    CHECK (progress_stage IN ('queued', 'preparing', 'uploading', 'submitting', 'succeeded', 'failed', 'action_required', 'result_unknown', 'cancelled')),
  retry_of_task_id uuid,
  assets_frozen boolean NOT NULL DEFAULT false,
  execution_started_at timestamptz,
  execution_deadline_at timestamptz,
  result_reference_ciphertext text,
  result_public_url text,
  error_code text CHECK (error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  resource_version bigint NOT NULL DEFAULT 1 CHECK (resource_version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, idempotency_key),
  UNIQUE (workspace_id, batch_id, channel_account_id),
  FOREIGN KEY (workspace_id, batch_id) REFERENCES channels.publish_batches (workspace_id, id),
  FOREIGN KEY (workspace_id, channel_account_id, provider, execution_adapter)
    REFERENCES channels.channel_accounts (workspace_id, id, provider, execution_adapter),
  FOREIGN KEY (provider, execution_adapter, constraint_version)
    REFERENCES channels.publish_execution_contracts (provider, execution_adapter, capability_version),
  FOREIGN KEY (workspace_id, retry_of_task_id) REFERENCES channels.publish_tasks (workspace_id, id)
);

CREATE INDEX publish_tasks_account_idx ON channels.publish_tasks (workspace_id, channel_account_id);
CREATE INDEX publish_tasks_retry_idx ON channels.publish_tasks (workspace_id, retry_of_task_id) WHERE retry_of_task_id IS NOT NULL;

CREATE TABLE channels.publish_task_assets (
  workspace_id text NOT NULL,
  task_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('image', 'video', 'cover')),
  asset_order smallint NOT NULL CHECK (asset_order BETWEEN 1 AND 9),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, task_id, asset_id),
  UNIQUE (workspace_id, task_id, role, asset_order),
  FOREIGN KEY (workspace_id, task_id) REFERENCES channels.publish_tasks (workspace_id, id),
  FOREIGN KEY (workspace_id, asset_id) REFERENCES channels.publish_assets (workspace_id, id)
);

CREATE INDEX publish_task_assets_asset_idx ON channels.publish_task_assets (workspace_id, asset_id);

CREATE TABLE channels.publish_attempts (
  workspace_id text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no BETWEEN 1 AND 3),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'preparing', 'uploading', 'submitting', 'succeeded', 'failed', 'action_required', 'result_unknown', 'cancelled')),
  retry_reason_code text CHECK (retry_reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  lease_owner text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  account_lease_id uuid,
  available_at timestamptz NOT NULL DEFAULT now(),
  submission_started_at timestamptz,
  upstream_request_id text,
  upstream_status_summary jsonb,
  error_code text CHECK (error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, task_id, attempt_no),
  FOREIGN KEY (workspace_id, task_id) REFERENCES channels.publish_tasks (workspace_id, id)
);

CREATE INDEX publish_attempts_ready_idx ON channels.publish_attempts (available_at, workspace_id, id)
  WHERE status = 'queued';
CREATE INDEX publish_attempts_lease_expiry_idx ON channels.publish_attempts (lease_expires_at, workspace_id, id)
  WHERE lease_expires_at IS NOT NULL;
CREATE UNIQUE INDEX publish_attempts_submission_once_idx ON channels.publish_attempts (workspace_id, task_id)
  WHERE submission_started_at IS NOT NULL;

CREATE TABLE channels.account_runtime_leases (
  workspace_id text NOT NULL,
  channel_account_id uuid NOT NULL,
  lease_id uuid NOT NULL DEFAULT gen_random_uuid(),
  lease_kind text NOT NULL CHECK (lease_kind IN ('publish', 'connection')),
  lease_owner text NOT NULL,
  lease_expires_at timestamptz NOT NULL,
  heartbeat_at timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, channel_account_id),
  FOREIGN KEY (workspace_id, channel_account_id) REFERENCES channels.channel_accounts (workspace_id, id)
);

CREATE INDEX account_runtime_leases_expiry_idx ON channels.account_runtime_leases (lease_expires_at);

CREATE TABLE channels.idempotency_records (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  operation text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  resource_type text NOT NULL,
  resource_id uuid NOT NULL,
  result_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, operation, idempotency_key)
);

CREATE TABLE channels.webhook_receipts (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  source text NOT NULL,
  event_id text NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, source, event_id)
);

CREATE TABLE channels.audit_log (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_id text NOT NULL,
  action text NOT NULL,
  target_id uuid,
  result_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);

CREATE INDEX audit_log_workspace_created_idx ON channels.audit_log (workspace_id, created_at DESC, id);
`;
