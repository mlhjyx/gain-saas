/** Durable workspace and asset cleanup receipts. The previous Channel Worker can still run on this schema. */
export const channelCleanupMigration = String.raw`
CREATE TABLE channels.cleanup_requests (
  workspace_id text NOT NULL CHECK (workspace_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  request_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('workspace', 'subject', 'publish_asset')),
  approved_scope jsonb NOT NULL CHECK (jsonb_typeof(approved_scope) = 'object'),
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'failed', 'completed')),
  frozen_at timestamptz,
  resources_scheduled_at timestamptz,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(counts) = 'object'),
  error_code text CHECK (error_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, request_id, kind)
);
CREATE INDEX cleanup_requests_worker_idx
  ON channels.cleanup_requests (next_attempt_at, workspace_id, request_id, kind)
  WHERE status <> 'completed' AND kind <> 'publish_asset';
CREATE INDEX cleanup_requests_workspace_time_idx
  ON channels.cleanup_requests (workspace_id, requested_at DESC, request_id);

ALTER TABLE channels.platform_authorizations
  ADD COLUMN cleanup_error_code text CHECK (cleanup_error_code ~ '^[A-Z][A-Z0-9_]{0,63}$');

CREATE FUNCTION channels.purge_workspace_audit(scope_id text, cleanup_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE removed integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM channels.cleanup_requests
     WHERE workspace_id = scope_id AND request_id = cleanup_id AND kind = 'workspace'
       AND status = 'running' AND resources_scheduled_at IS NOT NULL
  ) OR NOT EXISTS (
    SELECT 1 FROM channels.workspace_bindings
     WHERE workspace_id = scope_id AND status = 'disabled'
       AND NOT publishing_enabled AND NOT personal_whatsapp_enabled
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'CHANNEL_WORKSPACE_CLEANUP_NOT_AUTHORIZED';
  END IF;

  DELETE FROM channels.audit_log WHERE workspace_id = scope_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$$;
REVOKE ALL ON FUNCTION channels.purge_workspace_audit(text, uuid) FROM PUBLIC;
`;
