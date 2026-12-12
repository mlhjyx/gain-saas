/** Keep frozen bindings immutable outside the final, workspace-scoped removal step. */
export const workspaceAssetPurgeMigration = String.raw`
CREATE FUNCTION channels.purge_workspace_task_assets(scope_id text, cleanup_id uuid)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE removed integer;
BEGIN
  PERFORM 1
    FROM channels.cleanup_requests AS request
    JOIN channels.workspace_bindings AS binding USING (workspace_id)
   WHERE request.workspace_id = scope_id AND request.request_id = cleanup_id
     AND request.kind = 'workspace' AND request.approved_scope = '{}'::jsonb
     AND request.status = 'running' AND request.completed_at IS NULL
     AND request.frozen_at IS NOT NULL AND request.resources_scheduled_at IS NOT NULL
     AND request.counts @> '{"externalCleanupDone": true}'::jsonb
     AND binding.status = 'disabled' AND NOT binding.publishing_enabled AND NOT binding.personal_whatsapp_enabled
   FOR UPDATE OF request, binding;
  IF NOT FOUND OR EXISTS (
    SELECT 1 FROM channels.account_runtime_leases WHERE workspace_id = scope_id AND lease_expires_at > clock_timestamp()
  ) OR EXISTS (
    SELECT 1 FROM channels.publish_attempts WHERE workspace_id = scope_id
      AND status IN ('preparing', 'uploading', 'submitting') AND lease_expires_at > clock_timestamp()
  ) OR EXISTS (
    SELECT 1 FROM channels.publish_assets WHERE workspace_id = scope_id AND (status <> 'deleted' OR cleanup_required)
  ) OR EXISTS (
    SELECT 1 FROM channels.platform_authorization_upstream_mappings WHERE workspace_id = scope_id AND deleted_at IS NULL
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'CHANNEL_WORKSPACE_CLEANUP_NOT_AUTHORIZED';
  END IF;

  DELETE FROM channels.publish_task_assets WHERE workspace_id = scope_id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END
$$;
REVOKE ALL ON FUNCTION channels.purge_workspace_task_assets(text, uuid) FROM PUBLIC;

-- Retain the original insert and update checks. Only the dedicated definer can delete
-- on behalf of a runtime login, even if a runtime role inherits DELETE elsewhere.
CREATE FUNCTION channels.guard_task_asset_delete()
RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF current_user <> session_user AND current_user = pg_get_userbyid((
    SELECT proowner FROM pg_proc WHERE oid = 'channels.purge_workspace_task_assets(text,uuid)'::regprocedure
  )) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'publish task asset binding is immutable' USING ERRCODE = '23514';
END
$$;

DROP TRIGGER publish_task_assets_immutable ON channels.publish_task_assets;
CREATE TRIGGER publish_task_assets_immutable BEFORE INSERT OR UPDATE ON channels.publish_task_assets
  FOR EACH ROW EXECUTE FUNCTION channels.guard_publish_task_asset();
CREATE TRIGGER publish_task_assets_delete_guard BEFORE DELETE ON channels.publish_task_assets
  FOR EACH ROW EXECUTE FUNCTION channels.guard_task_asset_delete();
`;
