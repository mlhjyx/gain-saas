BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- An intent can precede the engine response or outlive a lost response.
-- No existing attempt, run or employee decision is imported here.
CREATE TABLE public.employee_discovery_confirmation (
  workspace_id uuid NOT NULL,
  plan_id uuid NOT NULL,
  confirmation_attempt_id uuid NOT NULL,
  reference uuid NOT NULL,
  action text NOT NULL,
  expected_version integer NOT NULL,
  seen_scope_digest text NOT NULL,
  membership_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL,
  subject_binding text NOT NULL,
  pause_count integer NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,plan_id,confirmation_attempt_id),
  CONSTRAINT discovery_confirmation_member FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT discovery_confirmation_shape CHECK (
    action IN ('confirm','reconfirm') AND expected_version BETWEEN 1 AND 2147483646
    AND seen_scope_digest ~ '^[0-9a-f]{64}$' AND subject_binding ~ '^[0-9a-f]{64}$'
    AND role IN ('admin','member') AND pause_count BETWEEN 0 AND 1000 AND isfinite(recorded_at))
);
CREATE UNIQUE INDEX discovery_confirmation_reference
  ON public.employee_discovery_confirmation(workspace_id,reference);
CREATE INDEX discovery_confirmation_member_period
  ON public.employee_discovery_confirmation(workspace_id,membership_id,pause_count);

-- A continuation may reuse the original confirmation. The allocation is unique.
CREATE TABLE public.employee_discovery_run (
  workspace_id uuid NOT NULL,
  task_run_id uuid NOT NULL,
  reference uuid NOT NULL,
  plan_id uuid NOT NULL,
  confirmation_id uuid NOT NULL,
  plan_icp_id uuid NOT NULL,
  task_id uuid NOT NULL,
  attempt_key uuid NOT NULL,
  engine_request_sha256 text NOT NULL,
  membership_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL,
  subject_binding text NOT NULL,
  pause_count integer NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,task_run_id),
  CONSTRAINT discovery_run_confirmation FOREIGN KEY (workspace_id,reference)
    REFERENCES public.employee_discovery_confirmation(workspace_id,reference) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT discovery_run_allocation FOREIGN KEY (workspace_id,task_run_id)
    REFERENCES public.task_run(workspace_id,id) ON DELETE CASCADE ON UPDATE RESTRICT,
  CONSTRAINT discovery_run_shape CHECK (
    engine_request_sha256 ~ '^[0-9a-f]{64}$' AND subject_binding ~ '^[0-9a-f]{64}$'
    AND role IN ('admin','member') AND pause_count BETWEEN 0 AND 1000 AND isfinite(recorded_at))
);
CREATE INDEX discovery_run_reference ON public.employee_discovery_run(workspace_id,reference);
CREATE INDEX discovery_run_confirmation_id ON public.employee_discovery_run(workspace_id,confirmation_id);
CREATE INDEX discovery_run_member_period ON public.employee_discovery_run(workspace_id,membership_id,pause_count);

REVOKE ALL ON public.employee_discovery_confirmation,public.employee_discovery_run
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
ALTER TABLE public.employee_discovery_confirmation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_discovery_confirmation FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_discovery_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_discovery_run FORCE ROW LEVEL SECURITY;
CREATE POLICY discovery_confirmation_scope ON public.employee_discovery_confirmation
  USING (workspace_id=public.current_workspace_id()) WITH CHECK (workspace_id=public.current_workspace_id());
CREATE POLICY discovery_run_scope ON public.employee_discovery_run
  USING (workspace_id=public.current_workspace_id()) WITH CHECK (workspace_id=public.current_workspace_id());
GRANT SELECT,INSERT ON public.employee_discovery_confirmation TO gain_saas_app;
GRANT SELECT ON public.employee_discovery_run TO gain_saas_app;

CREATE FUNCTION public.guard_employee_discovery_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  -- The existing purge archives a workspace shell and removes task runs
  -- before memberships. Only the resulting FK cascades may remove evidence.
  IF TG_OP='DELETE' AND pg_trigger_depth()>1 AND OLD.workspace_id=public.current_workspace_id()
    AND EXISTS (SELECT FROM public.workspace w WHERE w.id=OLD.workspace_id
      AND w.status='ARCHIVED' AND w.status_note='PURGED' AND w.name='PURGED'
      AND w.onboarding_company_id IS NULL)
  THEN RETURN OLD; END IF;
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'EMPLOYEE_DISCOVERY_EVIDENCE_IMMUTABLE'; END IF;

  IF NEW.workspace_id IS DISTINCT FROM public.current_workspace_id()
    OR current_setting('transaction_isolation')<>'read committed'
    OR NOT EXISTS (SELECT FROM public.membership m
      WHERE m.workspace_id=NEW.workspace_id AND m.id=NEW.membership_id
        AND m.user_id=NEW.user_id AND m.role=NEW.role AND m.status='active')
  THEN RAISE EXCEPTION 'EMPLOYEE_DISCOVERY_SUBJECT_CHANGED'; END IF;
  NEW.recorded_at := clock_timestamp();

  IF TG_TABLE_NAME='employee_discovery_run' AND pg_trigger_depth()<>2
  THEN RAISE EXCEPTION 'EMPLOYEE_DISCOVERY_ALLOCATION_REQUIRED'; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_employee_discovery_evidence() FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER protect_discovery_confirmation BEFORE INSERT OR UPDATE OR DELETE
  ON public.employee_discovery_confirmation FOR EACH ROW EXECUTE FUNCTION public.guard_employee_discovery_evidence();
CREATE TRIGGER protect_discovery_run BEFORE INSERT OR UPDATE OR DELETE
  ON public.employee_discovery_run FOR EACH ROW EXECUTE FUNCTION public.guard_employee_discovery_evidence();

-- Only the insert of the preselected manual TaskRun can append this fact.
-- The application cannot attach one later, even by updating an old TaskRun
-- in the same transaction. A missing match leaves no grant and the new
-- allocation path checks the full returned binding before it can commit.
CREATE FUNCTION public.record_employee_discovery_allocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  binding jsonb := nullif(current_setting('app.employee_discovery_allocation',true),'')::jsonb;
  original uuid;
  confirmation uuid;
  profile uuid;
BEGIN
  IF TG_RELID<>'public.task_run'::regclass OR TG_OP<>'INSERT' OR pg_trigger_depth()<>1
    OR binding->>'taskRunId' IS DISTINCT FROM NEW.id::text
  THEN RETURN NULL; END IF;
  PERFORM set_config('app.employee_discovery_allocation','',true);
  IF NEW.workspace_id IS DISTINCT FROM public.current_workspace_id()
    OR NEW.status<>'RUNNING' OR NEW.finished_at IS NOT NULL
    OR NEW.dispatch_version<>0 OR NEW.dispatch_resume_key IS NOT NULL
    OR NEW.engine_run_id IS NOT NULL OR NEW.dispatch_candidate_run_id IS NOT NULL
    OR NEW.dispatch_candidate_event_id IS NOT NULL
  THEN RETURN NULL; END IF;
  original := (binding->>'reference')::uuid;
  confirmation := (NEW.dispatch_snapshot#>>'{body,confirmationId}')::uuid;
  profile := (NEW.dispatch_snapshot->>'planIcpId')::uuid;

  INSERT INTO public.employee_discovery_run
    (workspace_id,task_run_id,reference,plan_id,confirmation_id,plan_icp_id,task_id,
     attempt_key,engine_request_sha256,membership_id,user_id,role,subject_binding,pause_count)
  SELECT NEW.workspace_id,NEW.id,original,NEW.plan_id,confirmation,profile,NEW.task_id,
         NEW.attempt_key,NEW.engine_request_sha256,c.membership_id,NEW.requested_by,c.role,
         binding->>'subjectBinding',(binding->>'pauseCount')::integer
  FROM public.employee_discovery_confirmation c
  WHERE c.workspace_id=NEW.workspace_id AND c.reference=original AND c.plan_id=NEW.plan_id
    AND c.user_id=NEW.requested_by AND c.membership_id::text=binding->>'membershipId'
    AND c.role=binding->>'role' AND c.subject_binding=binding->>'subjectBinding'
    AND c.pause_count=(binding->>'pauseCount')::integer AND c.recorded_at<=clock_timestamp()
    AND NOT EXISTS (
      SELECT FROM public.employee_discovery_run r WHERE r.workspace_id=NEW.workspace_id
        AND ((r.reference=original AND (r.confirmation_id<>confirmation OR r.plan_icp_id<>profile))
          OR (r.confirmation_id=confirmation AND r.reference<>original))
    );
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.record_employee_discovery_allocation() FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER record_employee_discovery_allocation AFTER INSERT ON public.task_run
  FOR EACH ROW WHEN (NEW.trigger='manual' AND NEW.dispatch_state='DISPATCHING'
    AND NEW.dispatch_snapshot#>>'{body,confirmationId}' IS NOT NULL
    AND nullif(current_setting('app.employee_discovery_allocation',true),'') IS NOT NULL)
  EXECUTE FUNCTION public.record_employee_discovery_allocation();
COMMIT;
