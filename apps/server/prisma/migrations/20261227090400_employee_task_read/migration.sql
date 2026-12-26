BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The preceding concurrent build can have left an invalid index behind.
-- Do not publish any of this expansion until the exact key is usable.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
    WHERE i.indexrelid=to_regclass('public.acquisition_task_workspace_id_id_key')
      AND t.oid='public.acquisition_task'::regclass AND t.relrowsecurity AND t.relforcerowsecurity
      AND i.indisunique AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
      AND i.indnkeyatts=2 AND i.indnatts=2 AND i.indpred IS NULL AND i.indexprs IS NULL
      AND pg_get_indexdef(i.indexrelid,1,false)='workspace_id'
      AND pg_get_indexdef(i.indexrelid,2,false)='id'
  ) THEN RAISE EXCEPTION 'EMPLOYEE_TASK_SCOPE_INDEX_REQUIRED'; END IF;

  -- Only the existing helper owner can resolve cross-workspace conflicts and
  -- executed reviews. No new policy or privilege on the original task table.
  IF current_user IN ('gain_saas_app','gain_saas_admin')
    OR session_user IN ('gain_saas_app','gain_saas_admin')
    OR EXISTS (
      SELECT FROM (VALUES
        ('membership','membership_definer_helper_select'),
        ('admin_application_review','review_definer'),
        ('enterprise_execution_clearance','execution_owner'),
        ('enterprise_owner_activation','owner_activation_definer')
      ) required(rel,policy)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_policies p
        WHERE p.schemaname='public' AND p.tablename=required.rel AND p.policyname=required.policy
          AND current_user=ANY(p.roles) AND p.cmd IN ('ALL','SELECT')
          AND p.permissive='PERMISSIVE' AND p.qual='true'
      )
    ) OR EXISTS (
      SELECT FROM (VALUES
        ('membership','SELECT'), ('membership','TRIGGER'), ('users','SELECT'), ('users','TRIGGER'),
        ('workspace','SELECT'), ('workspace','TRIGGER'), ('enterprise','TRIGGER'),
        ('admin_application_review','SELECT'), ('admin_application_review','TRIGGER'),
        ('enterprise_execution_clearance','SELECT'), ('enterprise_owner_activation','SELECT'),
        ('enterprise_owner_activation','TRIGGER'), ('workspace_employee_policy','TRIGGER'),
        ('employee_activation','TRIGGER')
      ) required(rel,priv)
      WHERE NOT has_table_privilege('public.' || required.rel,required.priv)
    ) OR EXISTS (
      SELECT FROM (VALUES
        ('acquisition_task','id'), ('acquisition_task','workspace_id'),
        ('membership','workspace_id'), ('membership','id'), ('enterprise','workspace_id')
      ) required(rel,col)
      WHERE NOT has_column_privilege('public.' || required.rel,required.col,'REFERENCES')
    ) OR EXISTS (
      SELECT FROM unnest(ARRAY['workspace_id','id','created_at']) col
      WHERE NOT has_column_privilege('public.acquisition_task',col,'SELECT')
    ) OR EXISTS (
      -- FOR SHARE requires UPDATE on at least one column, even for a read.
      SELECT FROM unnest(ARRAY['acquisition_task','membership','users','workspace']) rel
      WHERE NOT has_any_column_privilege('public.' || rel,'UPDATE')
    ) OR NOT has_schema_privilege('public','CREATE')
      OR NOT has_function_privilege('public.current_workspace_id()', 'EXECUTE')
      OR NOT has_function_privilege('public.app_employee_undisputed()', 'EXECUTE')
      OR NOT has_function_privilege('public.app_employee_authority()', 'EXECUTE')
      OR NOT has_function_privilege('public.app_can_login_workspace(uuid,uuid)', 'EXECUTE')
  THEN RAISE EXCEPTION 'EMPLOYEE_TASK_REQUIRES_HELPER_OWNER'; END IF;
END $$;

-- Empty by design. A creator, an earlier run and a purchase assignment do
-- not establish a new task responsibility or a right to read the task.
CREATE TABLE public.employee_task_responsibility (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  task_id uuid NOT NULL,
  owner_membership_id uuid NOT NULL,
  version integer NOT NULL,
  decision_ref text NOT NULL,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lookback_from timestamptz NOT NULL,
  ended_at timestamptz,
  end_decision_ref text,
  end_owner_status text,
  end_owner_pause_request_id uuid,
  end_owner_authority_after timestamptz,
  CONSTRAINT task_responsibility_enterprise FOREIGN KEY (workspace_id)
    REFERENCES public.enterprise(workspace_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT task_responsibility_task FOREIGN KEY (workspace_id,task_id)
    REFERENCES public.acquisition_task(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT task_responsibility_appointment FOREIGN KEY (workspace_id,owner_membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT task_responsibility_origin CHECK (
    version>0 AND decision_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
    AND isfinite(accepted_at) AND isfinite(lookback_from) AND lookback_from<=accepted_at),
  CONSTRAINT task_responsibility_termination CHECK (
    (ended_at IS NULL AND end_decision_ref IS NULL AND end_owner_status IS NULL
      AND end_owner_pause_request_id IS NULL AND end_owner_authority_after IS NULL) OR
    (ended_at IS NOT NULL AND isfinite(ended_at) AND ended_at>=accepted_at
      AND end_decision_ref IS NOT NULL AND end_decision_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
      AND (end_decision_ref NOT LIKE 'departure:%' OR end_decision_ref='departure:' || id::text)
      AND end_owner_status IS NOT NULL AND btrim(end_owner_status)<>''))
);
CREATE UNIQUE INDEX employee_task_responsibility_current
  ON public.employee_task_responsibility(workspace_id,task_id) WHERE ended_at IS NULL;
CREATE UNIQUE INDEX employee_task_responsibility_version
  ON public.employee_task_responsibility(workspace_id,task_id,version);
CREATE UNIQUE INDEX employee_task_responsibility_decision
  ON public.employee_task_responsibility(workspace_id,decision_ref);
CREATE UNIQUE INDEX employee_task_responsibility_end
  ON public.employee_task_responsibility(workspace_id,end_decision_ref);
CREATE INDEX employee_task_responsibility_owner
  ON public.employee_task_responsibility(workspace_id,owner_membership_id);

CREATE TABLE public.employee_task_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  position text NOT NULL,
  action text NOT NULL,
  scope text NOT NULL,
  decision_ref text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CONSTRAINT task_access_enterprise FOREIGN KEY (workspace_id)
    REFERENCES public.enterprise(workspace_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT task_access_appointment FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT task_access_ceiling CHECK (
    decision_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$' AND action IN ('task.read','run.read')
    AND position IN ('owner','admin','supervisor','sales')
    AND (scope='self' OR (scope='enterprise' AND position IN ('owner','admin')))),
  CONSTRAINT task_access_lifetime CHECK (
    isfinite(issued_at) AND isfinite(expires_at) AND expires_at>issued_at
    AND (revoked_at IS NULL OR (isfinite(revoked_at) AND revoked_at>=issued_at)))
);
CREATE UNIQUE INDEX employee_task_access_current
  ON public.employee_task_access(workspace_id,membership_id,action) WHERE revoked_at IS NULL;
CREATE UNIQUE INDEX employee_task_access_decision ON public.employee_task_access(workspace_id,decision_ref);
CREATE INDEX employee_task_access_history ON public.employee_task_access(workspace_id,membership_id,action,revoked_at);

ALTER TABLE public.employee_task_responsibility ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_task_responsibility FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_task_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_task_access FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.employee_task_responsibility,public.employee_task_access FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE POLICY task_responsibility_owner ON public.employee_task_responsibility TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY task_responsibility_read ON public.employee_task_responsibility FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
CREATE POLICY task_access_owner ON public.employee_task_access TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY task_access_read ON public.employee_task_access FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
-- Preserve the decision sources and the former owner's pause evidence for
-- the controlled writer. They are not inputs to the employee projection.
GRANT SELECT(id,workspace_id,task_id,owner_membership_id,version,accepted_at,lookback_from,ended_at)
  ON public.employee_task_responsibility TO gain_saas_app;
GRANT SELECT(id,workspace_id,membership_id,position,action,scope,issued_at,expires_at,revoked_at)
  ON public.employee_task_access TO gain_saas_app;

-- There is no runtime issuer. A controlled writer must already be in the
-- verified tenant transaction. Both successful and failed statements leave
-- the caller's context untouched. Times of effect are database facts.
CREATE FUNCTION public.guard_employee_task_decision() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  appointment uuid;
  actor uuid;
  actual_position text;
  task_created timestamptz;
  previous public.employee_task_responsibility%ROWTYPE;
  prior_grant public.employee_task_access%ROWTYPE;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'EMPLOYEE_TASK_HISTORY_IMMUTABLE'; END IF;
  IF NEW.workspace_id IS NULL OR public.current_workspace_id() IS DISTINCT FROM NEW.workspace_id
    THEN RAISE EXCEPTION 'EMPLOYEE_TASK_CONTEXT_REQUIRED'; END IF;

  IF TG_OP='UPDATE' THEN
    IF TG_TABLE_NAME='employee_task_access' THEN
      IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
        OR (to_jsonb(NEW)-'revoked_at') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at')
        THEN RAISE EXCEPTION 'EMPLOYEE_TASK_HISTORY_IMMUTABLE'; END IF;
      NEW.revoked_at := clock_timestamp();
    ELSE
      IF OLD.ended_at IS NOT NULL OR NEW.ended_at IS NULL OR NEW.end_decision_ref IS NULL
        OR (NEW.id,NEW.workspace_id,NEW.task_id,NEW.owner_membership_id,NEW.version,
            NEW.decision_ref,NEW.accepted_at,NEW.lookback_from)
          IS DISTINCT FROM (OLD.id,OLD.workspace_id,OLD.task_id,OLD.owner_membership_id,OLD.version,
            OLD.decision_ref,OLD.accepted_at,OLD.lookback_from)
        THEN RAISE EXCEPTION 'EMPLOYEE_TASK_HISTORY_IMMUTABLE'; END IF;
      -- A pending handover is bound to the original pause or appointment.
      -- Resume, a different pause and a role change invalidate its evidence.
      PERFORM FROM public.membership m
        WHERE m.workspace_id=OLD.workspace_id AND m.id=OLD.owner_membership_id
          AND (m.status,m.pause_request_id,m.personal_authority_after)
            IS NOT DISTINCT FROM (NEW.end_owner_status,NEW.end_owner_pause_request_id,NEW.end_owner_authority_after)
        FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_TASK_PREDECESSOR_CHANGED'; END IF;
      NEW.ended_at := clock_timestamp();
    END IF;
    RETURN NEW;
  END IF;

  IF current_setting('transaction_isolation')<>'read committed'
    OR session_user IN ('gain_saas_app','gain_saas_admin')
    THEN RAISE EXCEPTION 'EMPLOYEE_TASK_DECISION_INVALID'; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(NEW.workspace_id::text));

  -- Matching replays have no effect, including after retirement. A reused
  -- reference cannot substitute a new grantee, validity period or history.
  IF TG_TABLE_NAME='employee_task_access' THEN
    IF NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'EMPLOYEE_TASK_DECISION_INVALID'; END IF;
    SELECT * INTO prior_grant FROM public.employee_task_access
      WHERE workspace_id=NEW.workspace_id AND decision_ref=NEW.decision_ref;
    IF FOUND THEN
      IF (prior_grant.membership_id,prior_grant.position,prior_grant.action,prior_grant.scope,prior_grant.expires_at)
        IS DISTINCT FROM (NEW.membership_id,NEW.position,NEW.action,NEW.scope,NEW.expires_at)
        THEN RAISE EXCEPTION 'EMPLOYEE_TASK_DECISION_CONFLICT'; END IF;
      RETURN NULL;
    END IF;
    appointment := NEW.membership_id;
  ELSE
    IF NEW.ended_at IS NOT NULL OR NEW.end_decision_ref IS NOT NULL OR NEW.end_owner_status IS NOT NULL
       OR NEW.end_owner_pause_request_id IS NOT NULL OR NEW.end_owner_authority_after IS NOT NULL
       THEN RAISE EXCEPTION 'EMPLOYEE_TASK_DECISION_INVALID'; END IF;
    SELECT * INTO previous FROM public.employee_task_responsibility
      WHERE workspace_id=NEW.workspace_id AND decision_ref=NEW.decision_ref;
    IF FOUND THEN
      IF (previous.task_id,previous.owner_membership_id,previous.version,previous.lookback_from)
        IS DISTINCT FROM (NEW.task_id,NEW.owner_membership_id,NEW.version,coalesce(NEW.lookback_from,previous.accepted_at))
        THEN RAISE EXCEPTION 'EMPLOYEE_TASK_DECISION_CONFLICT'; END IF;
      RETURN NULL;
    END IF;
    appointment := NEW.owner_membership_id;
  END IF;

  SELECT m.user_id INTO actor FROM public.membership m JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.workspace_id=NEW.workspace_id AND m.id=appointment
      AND m.status='active' AND u.status='active' AND w.status='ACTIVE'
      AND w.onboarding_completed_at IS NOT NULL AND w.onboarding_company_id IS NOT NULL
    FOR SHARE OF m,u,w;
  IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_TASK_MEMBER_REQUIRED'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('employee-task-user'),hashtext(actor::text));
  IF public.app_can_login_workspace(actor,NEW.workspace_id) IS NOT TRUE
    OR public.app_employee_undisputed() IS NOT TRUE OR NOT EXISTS (
      -- Original activation establishes the company, even after a transfer.
      SELECT FROM public.enterprise_owner_activation first_owner
      JOIN public.enterprise_execution_clearance c
        ON c.reference=first_owner.reference AND c.workspace_id=first_owner.workspace_id
      JOIN public.admin_application_review r ON r.reference=c.reference
      WHERE c.workspace_id=NEW.workspace_id AND c.executed_at IS NOT NULL AND c.revoked_at IS NULL
        AND c.previous_owner_id IS NULL AND c.owner_id=first_owner.membership_id
        AND r.stage='approved' AND btrim(r.subject_key)<>''
    ) THEN RAISE EXCEPTION 'EMPLOYEE_TASK_DECISION_INVALID'; END IF;

  SELECT CASE WHEN a.owner_id=m.id THEN 'owner' ELSE m.position END INTO actual_position
    FROM public.app_employee_authority() a
    JOIN public.membership m ON m.workspace_id=NEW.workspace_id AND m.id=appointment
    JOIN public.membership o ON o.workspace_id=m.workspace_id AND o.id=a.owner_id
    JOIN public.users ou ON ou.id=o.user_id
    WHERE o.status='active' AND o.role='admin' AND ou.status='active'
      AND public.app_can_login_workspace(o.user_id,o.workspace_id) AND a.seat_limit >= (
      SELECT count(*) FROM public.membership n
        WHERE n.workspace_id=NEW.workspace_id AND n.status NOT IN ('left','removed','departed','cancelled'))
      AND ((m.role='admin' AND (a.owner_id=m.id OR m.position='admin'))
        OR (a.owner_id<>m.id AND m.role='member' AND m.position IN ('sales','supervisor')))
    FOR SHARE OF o,ou;
  IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_TASK_DECISION_INVALID'; END IF;

  IF TG_TABLE_NAME='employee_task_access' THEN
    IF NEW.position IS DISTINCT FROM actual_position THEN RAISE EXCEPTION 'EMPLOYEE_TASK_POSITION_CHANGED'; END IF;
    NEW.issued_at := clock_timestamp();
  ELSE
    -- The caller's verified transaction-local setting is still in effect here.
    -- The existing acquisition_task policy applies even to its table owner.
    SELECT t.created_at AT TIME ZONE 'UTC' INTO task_created FROM public.acquisition_task t
      WHERE t.workspace_id=NEW.workspace_id AND t.id=NEW.task_id FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_TASK_NOT_FOUND'; END IF;
    SELECT * INTO previous FROM public.employee_task_responsibility
      WHERE workspace_id=NEW.workspace_id AND task_id=NEW.task_id ORDER BY version DESC LIMIT 1;
    IF NEW.version IS DISTINCT FROM coalesce(previous.version,0)+1
       OR (previous.id IS NOT NULL AND previous.ended_at IS NULL)
       THEN RAISE EXCEPTION 'EMPLOYEE_TASK_VERSION_CONFLICT'; END IF;
    NEW.accepted_at := clock_timestamp();
    NEW.lookback_from := coalesce(NEW.lookback_from,NEW.accepted_at);
    IF NEW.lookback_from<task_created OR NEW.lookback_from>NEW.accepted_at
      OR NEW.accepted_at<previous.ended_at THEN RAISE EXCEPTION 'EMPLOYEE_TASK_LOOKBACK_INVALID'; END IF;
  END IF;
  RETURN NEW;
END $$;

-- Some events have no tenant context. Resolve the affected workspaces from
-- their authoritative records. Restore the transaction-local setting after
-- working in each affected scope. No task scan for revocations.
CREATE FUNCTION public.retire_employee_task_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  prior_scope text := current_setting('app.current_workspace_id',true);
  affected record;
  ws uuid;
BEGIN
  IF TG_TABLE_NAME='admin_application_review' THEN
    IF NEW.stage<>'disputed' THEN RETURN NULL; END IF;
    PERFORM pg_advisory_xact_lock(hashtext('enterprise-review-approval'));
    FOR ws IN
      SELECT NEW.target_workspace_id WHERE NEW.target_workspace_id IS NOT NULL
      UNION
      SELECT c.workspace_id FROM public.enterprise_execution_clearance c
        JOIN public.admin_application_review r ON r.reference=c.reference
        WHERE c.executed_at IS NOT NULL AND btrim(NEW.subject_key)<>'' AND r.subject_key=NEW.subject_key
    LOOP
      PERFORM set_config('app.current_workspace_id',ws::text,true);
      UPDATE public.employee_task_access SET revoked_at=clock_timestamp()
        WHERE workspace_id=ws AND revoked_at IS NULL;
    END LOOP;
    PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
    RETURN NULL;
  ELSIF TG_TABLE_NAME='users' THEN
    IF (OLD.status,OLD.personal_authority_after) IS NOT DISTINCT FROM (NEW.status,NEW.personal_authority_after)
      THEN RETURN NULL; END IF;
    FOR affected IN SELECT id,workspace_id FROM public.membership WHERE user_id=OLD.id LOOP
      PERFORM set_config('app.current_workspace_id',affected.workspace_id::text,true);
      UPDATE public.employee_task_access SET revoked_at=clock_timestamp()
        WHERE workspace_id=affected.workspace_id AND membership_id=affected.id AND revoked_at IS NULL;
    END LOOP;
    PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
    RETURN NULL;
  ELSIF TG_TABLE_NAME='membership' THEN
    IF TG_OP='UPDATE' AND (OLD.status,OLD.user_id,OLD.role,OLD.position,OLD.workspace_id)
        IS DISTINCT FROM (NEW.status,NEW.user_id,NEW.role,NEW.position,NEW.workspace_id) THEN
      PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
      -- Historical decisions must not move to a replacement account or
      -- come back to life by reopening a completed appointment.
      IF (OLD.user_id IS DISTINCT FROM NEW.user_id OR
          (OLD.status IN ('left','removed','departed','cancelled')
           AND NEW.status NOT IN ('left','removed','departed','cancelled')))
        AND (EXISTS (SELECT FROM public.employee_task_access
              WHERE workspace_id=OLD.workspace_id AND membership_id=OLD.id)
          OR EXISTS (SELECT FROM public.employee_task_responsibility
              WHERE workspace_id=OLD.workspace_id AND owner_membership_id=OLD.id))
        THEN RAISE EXCEPTION 'EMPLOYEE_TASK_APPOINTMENT_IMMUTABLE'; END IF;
      UPDATE public.employee_task_access SET revoked_at=clock_timestamp()
        WHERE workspace_id=OLD.workspace_id AND membership_id=OLD.id AND revoked_at IS NULL;
      IF NEW.status IN ('left','removed','departed','cancelled') THEN
        UPDATE public.employee_task_responsibility SET ended_at=clock_timestamp(),
          end_decision_ref='departure:' || id::text, end_owner_status=NEW.status,
          end_owner_pause_request_id=NEW.pause_request_id, end_owner_authority_after=NEW.personal_authority_after
          WHERE workspace_id=OLD.workspace_id AND owner_membership_id=OLD.id AND ended_at IS NULL;
      END IF;
    END IF;
    IF NEW.status NOT IN ('left','removed','departed','cancelled') THEN
      PERFORM pg_advisory_xact_lock(hashtext('employee-task-user'),hashtext(NEW.user_id::text));
      FOR affected IN SELECT id,workspace_id FROM public.membership WHERE user_id=NEW.user_id AND id<>NEW.id LOOP
        PERFORM set_config('app.current_workspace_id',affected.workspace_id::text,true);
        UPDATE public.employee_task_access SET revoked_at=clock_timestamp()
          WHERE workspace_id=affected.workspace_id AND membership_id=affected.id AND revoked_at IS NULL;
      END LOOP;
    END IF;
    PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
    RETURN NULL;
  ELSIF TG_TABLE_NAME='employee_activation' THEN
    IF TG_OP='DELETE' OR (OLD.user_id,OLD.membership_id,OLD.workspace_id,OLD.activated_at,OLD.revoked_at)
        IS DISTINCT FROM (NEW.user_id,NEW.membership_id,NEW.workspace_id,NEW.activated_at,NEW.revoked_at) THEN
      PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
      UPDATE public.employee_task_access SET revoked_at=clock_timestamp()
        WHERE workspace_id=OLD.workspace_id AND membership_id=OLD.membership_id AND revoked_at IS NULL;
    END IF;
    PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
    RETURN NULL;
  ELSIF TG_TABLE_NAME='workspace' THEN
    IF (OLD.status,OLD.onboarding_completed_at,OLD.onboarding_company_id,OLD.personal_authority_after)
        IS NOT DISTINCT FROM (NEW.status,NEW.onboarding_completed_at,NEW.onboarding_company_id,NEW.personal_authority_after)
      THEN RETURN NULL; END IF;
    ws := OLD.id;
  ELSE
    IF TG_TABLE_NAME='enterprise' THEN
      IF (OLD.verification_status,OLD.owner_membership_id,OLD.registration_region,OLD.registration_number)
          IS NOT DISTINCT FROM (NEW.verification_status,NEW.owner_membership_id,NEW.registration_region,NEW.registration_number)
        THEN RETURN NULL; END IF;
    ELSIF TG_TABLE_NAME='enterprise_owner_activation' AND TG_OP='UPDATE' THEN
      IF (OLD.enterprise_id,OLD.workspace_id,OLD.membership_id,OLD.user_id,OLD.reference,OLD.activated_at,OLD.revoked_at)
          IS NOT DISTINCT FROM (NEW.enterprise_id,NEW.workspace_id,NEW.membership_id,NEW.user_id,NEW.reference,NEW.activated_at,NEW.revoked_at)
        THEN RETURN NULL; END IF;
    ELSIF TG_TABLE_NAME='workspace_employee_policy' AND TG_OP='UPDATE' THEN
      IF (OLD.workspace_id,OLD.seat_limit) IS NOT DISTINCT FROM (NEW.workspace_id,NEW.seat_limit)
        THEN RETURN NULL; END IF;
    END IF;
    ws := OLD.workspace_id;
  END IF;
  PERFORM set_config('app.current_workspace_id',ws::text,true);
  UPDATE public.employee_task_access SET revoked_at=clock_timestamp()
    WHERE workspace_id=ws AND revoked_at IS NULL;
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
  RAISE;
END $$;

REVOKE ALL ON FUNCTION public.guard_employee_task_decision(),public.retire_employee_task_access()
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER protect_task_responsibility BEFORE INSERT OR UPDATE OR DELETE ON public.employee_task_responsibility
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_task_decision();
CREATE TRIGGER protect_task_access BEFORE INSERT OR UPDATE OR DELETE ON public.employee_task_access
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_task_decision();
CREATE TRIGGER retire_task_dispute AFTER INSERT OR UPDATE ON public.admin_application_review
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_task_access();
CREATE TRIGGER retire_task_appointment AFTER INSERT OR UPDATE ON public.membership
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_task_access();
CREATE TRIGGER retire_task_account AFTER UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_task_access();
CREATE TRIGGER retire_task_onboarding AFTER UPDATE ON public.workspace
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_task_access();
CREATE TRIGGER retire_task_enterprise AFTER UPDATE ON public.enterprise
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_task_access();
CREATE TRIGGER retire_task_owner_activation AFTER UPDATE OR DELETE ON public.enterprise_owner_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_task_access();
CREATE TRIGGER retire_task_employee_activation AFTER UPDATE OR DELETE ON public.employee_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_task_access();
CREATE TRIGGER retire_task_policy AFTER UPDATE OR DELETE ON public.workspace_employee_policy
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_task_access();
COMMIT;
