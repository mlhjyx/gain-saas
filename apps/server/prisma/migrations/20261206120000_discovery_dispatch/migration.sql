BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE task_run
  ADD COLUMN dispatch_state TEXT,
  ADD COLUMN dispatch_snapshot JSONB,
  ADD COLUMN engine_request_sha256 VARCHAR(64),
  ADD COLUMN dispatch_version INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN dispatch_next_check_at TIMESTAMP(3),
  ADD COLUMN dispatch_check_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN dispatch_consecutive_misses INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN dispatch_lease_until TIMESTAMP(3),
  ADD COLUMN dispatch_verify_since TIMESTAMP(3),
  ADD COLUMN dispatch_resume_key UUID,
  ADD COLUMN dispatch_candidate_event_id TEXT,
  ADD COLUMN dispatch_candidate_run_id UUID,
  ADD COLUMN dispatch_error TEXT;
CREATE UNIQUE INDEX task_run_workspace_id_id_key ON task_run(workspace_id, id);
CREATE UNIQUE INDEX task_run_unresolved_plan ON task_run(workspace_id, plan_id)
  WHERE dispatch_state IN ('DISPATCHING','VERIFYING','REVIEW');
CREATE INDEX task_run_dispatch_due ON task_run(workspace_id, dispatch_next_check_at)
  WHERE dispatch_next_check_at IS NOT NULL;
ALTER TABLE task_run ADD CONSTRAINT task_run_dispatch_shape CHECK (
  (dispatch_state IS NULL AND dispatch_snapshot IS NULL AND engine_request_sha256 IS NULL)
  OR (dispatch_state IS NOT NULL AND dispatch_state IN ('DISPATCHING','VERIFYING','REVIEW','CONFIRMED','REJECTED')
    AND plan_id IS NOT NULL AND attempt_key IS NOT NULL
    AND engine_request_sha256 IS NOT NULL AND engine_request_sha256 ~ '^[0-9a-f]{64}$'
    AND dispatch_snapshot IS NOT NULL AND (
      jsonb_typeof(dispatch_snapshot) = 'object'
      AND dispatch_snapshot ?& ARRAY['workspaceId','requestedBy','planId','body']
      AND dispatch_snapshot - ARRAY['workspaceId','requestedBy','planId','body'] = '{}'::jsonb
      AND lower(dispatch_snapshot->>'workspaceId') = workspace_id::text
      AND lower(dispatch_snapshot->>'requestedBy') = requested_by::text
      AND lower(dispatch_snapshot->>'planId') = plan_id::text
      AND jsonb_typeof(dispatch_snapshot->'body') = 'object'
      AND (dispatch_snapshot->'body') - ARRAY['attemptId','taskRef','manufacturerNetworkRevision'] = '{}'::jsonb
      AND jsonb_typeof(dispatch_snapshot#>'{body,taskRef}') = 'object'
      AND (dispatch_snapshot#>'{body,taskRef}') - ARRAY['taskId','taskRunId'] = '{}'::jsonb
      AND lower(dispatch_snapshot#>>'{body,taskRef,taskId}') = task_id::text
      AND lower(dispatch_snapshot#>>'{body,taskRef,taskRunId}') = id::text
      AND (NOT (dispatch_snapshot->'body' ? 'attemptId') OR lower(dispatch_snapshot#>>'{body,attemptId}') = attempt_key::text)
      AND (NOT (dispatch_snapshot->'body' ? 'manufacturerNetworkRevision') OR
        dispatch_snapshot#>>'{body,manufacturerNetworkRevision}' IN ('manufacturer-network/v1','manufacturer-network/v2'))
    ) IS TRUE)
) NOT VALID;
CREATE TABLE dispatch_review (
  workspace_id UUID NOT NULL, task_run_id UUID NOT NULL, opened_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reason TEXT NOT NULL, claimed_by UUID, authorized_at TIMESTAMP(3), closed_at TIMESTAMP(3),
  PRIMARY KEY(workspace_id, task_run_id),
  FOREIGN KEY(workspace_id, task_run_id) REFERENCES task_run(workspace_id,id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX dispatch_review_workspace_id_closed_at_opened_at_idx ON dispatch_review(workspace_id,closed_at,opened_at);
ALTER TABLE dispatch_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE dispatch_review FORCE ROW LEVEL SECURITY;
CREATE POLICY app_workspace_isolation ON dispatch_review USING (workspace_id = public.current_workspace_id())
  WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON dispatch_review FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON dispatch_review TO gain_saas_app;
COMMIT;
