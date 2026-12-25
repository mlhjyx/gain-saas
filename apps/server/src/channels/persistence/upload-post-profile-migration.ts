/** Share Upload-Post profiles across different providers in one workspace. */
export const uploadPostProfileMigration = String.raw`
CREATE TABLE channels.upload_post_profiles (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  adapter text NOT NULL CHECK (adapter = 'upload_post'),
  upstream_profile_username text NOT NULL CHECK (upstream_profile_username ~ '^[a-z0-9][a-z0-9_-]{15,63}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  PRIMARY KEY (workspace_id, id),
  UNIQUE (adapter, upstream_profile_username)
);

ALTER TABLE channels.platform_authorization_upstream_mappings
  ADD COLUMN profile_id uuid;

INSERT INTO channels.upload_post_profiles (workspace_id, adapter, upstream_profile_username)
SELECT DISTINCT workspace_id, adapter, upstream_profile_username
  FROM channels.platform_authorization_upstream_mappings;

UPDATE channels.platform_authorization_upstream_mappings AS mapping
   SET profile_id = profile.id
  FROM channels.upload_post_profiles AS profile
 WHERE profile.workspace_id = mapping.workspace_id
   AND profile.adapter = mapping.adapter
   AND profile.upstream_profile_username = mapping.upstream_profile_username;

ALTER TABLE channels.platform_authorization_upstream_mappings
  ADD CONSTRAINT platform_authorization_upstream_mappings_profile_not_null
    CHECK (profile_id IS NOT NULL) NOT VALID;

ALTER TABLE channels.platform_authorization_upstream_mappings
  ADD CONSTRAINT platform_authorization_upstream_mappings_profile_fk
    FOREIGN KEY (workspace_id, profile_id)
    REFERENCES channels.upload_post_profiles (workspace_id, id) NOT VALID;

ALTER TABLE channels.platform_authorization_upstream_mappings
  DROP CONSTRAINT IF EXISTS platform_authorization_upstre_adapter_upstream_profile_user_key;

CREATE INDEX platform_authorization_upstream_mappings_profile_idx
  ON channels.platform_authorization_upstream_mappings (workspace_id, profile_id)
  WHERE deleted_at IS NULL;
`;

/** Validate the backfilled profile references in a separate migration transaction. */
export const uploadPostProfileValidationMigration = String.raw`
ALTER TABLE channels.platform_authorization_upstream_mappings
  VALIDATE CONSTRAINT platform_authorization_upstream_mappings_profile_not_null;
ALTER TABLE channels.platform_authorization_upstream_mappings
  VALIDATE CONSTRAINT platform_authorization_upstream_mappings_profile_fk;
`;
