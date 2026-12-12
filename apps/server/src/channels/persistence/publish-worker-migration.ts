export const publishWorkerMigration = String.raw`
ALTER TABLE channels.worker_heartbeats
  ADD COLUMN publish_execution_routes jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD CONSTRAINT worker_heartbeats_publish_routes_check
    CHECK (jsonb_typeof(publish_execution_routes) = 'array') NOT VALID;

ALTER TABLE channels.worker_heartbeats VALIDATE CONSTRAINT worker_heartbeats_publish_routes_check;

CREATE FUNCTION channels.guard_publish_submission_marker()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, channels, pg_temp
AS $function$
BEGIN
  IF OLD.submission_started_at IS NOT NULL AND
      (NEW.submission_started_at IS DISTINCT FROM OLD.submission_started_at
       OR NEW.upstream_request_id IS DISTINCT FROM OLD.upstream_request_id) THEN
    RAISE EXCEPTION 'publish submission marker is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER publish_attempts_marker_immutable
  BEFORE UPDATE OF submission_started_at, upstream_request_id ON channels.publish_attempts
  FOR EACH ROW EXECUTE FUNCTION channels.guard_publish_submission_marker();
`;
