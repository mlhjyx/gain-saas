BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE task_run ADD COLUMN IF NOT EXISTS dispatch_rejection_details JSONB;
DO $expand$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.task_run'::regclass
    AND conname='task_run_dispatch_shape_v2') THEN
ALTER TABLE task_run ADD CONSTRAINT task_run_dispatch_shape_v2 CHECK ((
  (dispatch_state IS NULL AND dispatch_snapshot IS NULL AND engine_request_sha256 IS NULL)
  OR (dispatch_state IS NOT NULL AND dispatch_state IN ('DISPATCHING','VERIFYING','REVIEW','CONFIRMED','REJECTED','ABANDONED_UNVERIFIED','LATE_ACCEPTED')
    AND (dispatch_state NOT IN ('ABANDONED_UNVERIFIED','LATE_ACCEPTED') OR
      (status = 'CANCELLED' AND finished_at IS NOT NULL AND
        ((dispatch_state = 'LATE_ACCEPTED') = (engine_run_id IS NOT NULL))))
    AND plan_id IS NOT NULL AND attempt_key IS NOT NULL
    AND engine_request_sha256 IS NOT NULL AND engine_request_sha256 ~ '^[0-9a-f]{64}$'
    AND dispatch_snapshot IS NOT NULL AND (
      jsonb_typeof(dispatch_snapshot) = 'object'
      AND dispatch_snapshot ?& ARRAY['workspaceId','requestedBy','planId','body']
      AND dispatch_snapshot - ARRAY['workspaceId','requestedBy','planId','body','planIcpId'] = '{}'::jsonb
      AND (
        (NOT (dispatch_snapshot ? 'planIcpId') AND NOT (dispatch_snapshot->'body' ? 'confirmationId'))
        OR (jsonb_typeof(dispatch_snapshot->'planIcpId') = 'string'
          AND dispatch_snapshot->>'planIcpId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          AND jsonb_typeof(dispatch_snapshot#>'{body,confirmationId}') = 'string'
          AND dispatch_snapshot#>>'{body,confirmationId}' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          AND jsonb_typeof(dispatch_snapshot#>'{body,attemptId}') = 'string')
      )
      AND lower(dispatch_snapshot->>'workspaceId') = workspace_id::text
      AND lower(dispatch_snapshot->>'requestedBy') = requested_by::text
      AND lower(dispatch_snapshot->>'planId') = plan_id::text
      AND jsonb_typeof(dispatch_snapshot->'body') = 'object'
      AND (dispatch_snapshot->'body') - ARRAY['attemptId','taskRef','manufacturerNetworkRevision','confirmationId'] = '{}'::jsonb
      AND jsonb_typeof(dispatch_snapshot#>'{body,taskRef}') = 'object'
      AND (dispatch_snapshot#>'{body,taskRef}') - ARRAY['taskId','taskRunId'] = '{}'::jsonb
      AND lower(dispatch_snapshot#>>'{body,taskRef,taskId}') = task_id::text
      AND lower(dispatch_snapshot#>>'{body,taskRef,taskRunId}') = id::text
      AND (NOT (dispatch_snapshot->'body' ? 'attemptId') OR lower(dispatch_snapshot#>>'{body,attemptId}') = attempt_key::text)
      AND (NOT (dispatch_snapshot->'body' ? 'manufacturerNetworkRevision') OR
        dispatch_snapshot#>>'{body,manufacturerNetworkRevision}' IN ('manufacturer-network/v1','manufacturer-network/v2'))
    ) IS TRUE)
) AND (CASE WHEN dispatch_state = 'REJECTED' THEN
  status = 'FAILED' AND finished_at IS NOT NULL AND engine_run_id IS NULL AND dispatch_error IS NOT NULL
  AND (CASE WHEN dispatch_error = 'MANUFACTURER_NETWORK_NOT_AVAILABLE' THEN dispatch_rejection_details IS NULL
    ELSE dispatch_snapshot ? 'planIcpId'
      AND jsonb_typeof(dispatch_rejection_details) = 'object'
      AND dispatch_rejection_details - ARRAY['category','missingMarkets','missingSources'] = '{}'::jsonb
      AND dispatch_rejection_details->>'category' = dispatch_error
      AND dispatch_error ~ '^[A-Z][A-Z0-9_]{1,79}$'
      AND jsonb_typeof(dispatch_rejection_details->'missingMarkets') = 'array'
      AND jsonb_typeof(dispatch_rejection_details->'missingSources') = 'array'
      AND NOT jsonb_path_exists(dispatch_rejection_details->'missingMarkets', 'strict $[*] ? (@.type() != "string" || !(@ like_regex "^[A-Z]{2}$"))')
      AND NOT jsonb_path_exists(dispatch_rejection_details->'missingSources', 'strict $[*] ? (@.type() != "string" || !(@ like_regex "^[a-z0-9_-]{1,80}$"))')
    END)
  ELSE dispatch_rejection_details IS NULL END) IS TRUE) NOT VALID;
  END IF;
END
$expand$;
CREATE OR REPLACE FUNCTION prevent_frozen_dispatch_update() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF OLD.dispatch_state IS NOT NULL AND (NEW.dispatch_state IS NULL OR
    ROW(NEW.id, NEW.workspace_id, NEW.task_id, NEW.requested_by, NEW.plan_id, NEW.attempt_key, NEW.dispatch_snapshot, NEW.engine_request_sha256)
    IS DISTINCT FROM
    ROW(OLD.id, OLD.workspace_id, OLD.task_id, OLD.requested_by, OLD.plan_id, OLD.attempt_key, OLD.dispatch_snapshot, OLD.engine_request_sha256))
  THEN RAISE EXCEPTION 'Frozen dispatch identity cannot change' USING ERRCODE = '23514'; END IF;
  IF (OLD.dispatch_state = 'LATE_ACCEPTED' AND NEW.dispatch_state <> 'LATE_ACCEPTED')
    OR (OLD.dispatch_state = 'ABANDONED_UNVERIFIED' AND NEW.dispatch_state NOT IN ('ABANDONED_UNVERIFIED','LATE_ACCEPTED'))
  THEN RAISE EXCEPTION 'Abandoned dispatch cannot be reopened' USING ERRCODE = '23514'; END IF;
  IF (OLD.dispatch_state IN ('CONFIRMED','REJECTED') AND OLD.dispatch_state IS DISTINCT FROM NEW.dispatch_state)
    OR (OLD.dispatch_state IN ('CONFIRMED','LATE_ACCEPTED') AND OLD.engine_run_id IS NOT NULL
        AND NEW.engine_run_id IS DISTINCT FROM OLD.engine_run_id)
    OR (OLD.dispatch_state = 'REJECTED' AND ROW(OLD.dispatch_error, OLD.dispatch_rejection_details, OLD.finished_at)
        IS DISTINCT FROM ROW(NEW.dispatch_error, NEW.dispatch_rejection_details, NEW.finished_at))
  THEN RAISE EXCEPTION 'Settled dispatch cannot change' USING ERRCODE = '23514'; END IF;
  RETURN NEW;
END $$;
COMMIT;
