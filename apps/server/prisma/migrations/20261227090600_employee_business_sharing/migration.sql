BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The existing non-runtime helper owner installs this optional expansion.
-- No capability is inferred from previous appointments or read permissions.
DO $$
BEGIN
  IF current_user IN ('gain_saas_app','gain_saas_admin') OR session_user IN ('gain_saas_app','gain_saas_admin')
    OR EXISTS (
      SELECT FROM unnest(ARRAY['membership','users','workspace','enterprise','employee_activation',
        'workspace_employee_policy','enterprise_owner_activation','admin_application_review',
        'purchase_project','purchase_mode','followup_engagement','followup_delivery',
        'employee_task_responsibility']) rel
      WHERE NOT has_table_privilege('public.' || rel,'TRIGGER')
    ) OR EXISTS (
      SELECT FROM unnest(ARRAY['membership','users','workspace','enterprise','employee_organization_member',
        'employee_department','session','employee_task_responsibility','purchase_project',
        'followup_engagement','followup_delivery','enterprise_owner_activation',
        'enterprise_execution_clearance','admin_application_review']) rel
      WHERE NOT has_table_privilege('public.' || rel,'SELECT')
    ) OR NOT EXISTS (
      SELECT FROM pg_catalog.pg_class c WHERE c.oid='public.purchase_project'::regclass
        AND c.relowner=current_user::regrole AND c.relrowsecurity AND c.relforcerowsecurity
    ) OR NOT EXISTS (
      SELECT FROM pg_catalog.pg_policies p WHERE p.schemaname='public' AND p.tablename='membership'
        AND p.policyname='membership_definer_helper_select' AND current_user=ANY(p.roles) AND p.qual='true'
    ) OR NOT has_table_privilege('public.audit_log','INSERT')
      OR NOT has_function_privilege('public.app_employee_organization_version(uuid)','EXECUTE')
      OR NOT has_function_privilege('public.app_employee_authority()','EXECUTE')
      OR NOT has_function_privilege('public.app_employee_undisputed()','EXECUTE')
      OR NOT has_function_privilege('public.app_can_login_workspace(uuid,uuid)','EXECUTE')
    THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_REQUIRES_HELPER_OWNER'; END IF;
END $$;

-- An offline decision bounds one action on exactly one existing object.
-- Department scope records an explicit snapshot, never a future wildcard.
CREATE TABLE public.employee_sharing_authority (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  issuer_id uuid NOT NULL,
  action text NOT NULL,
  resource_id uuid NOT NULL,
  scope text NOT NULL,
  department_id uuid,
  decision_ref text NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  history_from timestamptz,
  revoked_at timestamptz,
  PRIMARY KEY (workspace_id,id),
  CONSTRAINT sharing_enterprise FOREIGN KEY (workspace_id) REFERENCES public.enterprise(workspace_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT sharing_issuer FOREIGN KEY (workspace_id,issuer_id) REFERENCES public.membership(workspace_id,id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT sharing_department FOREIGN KEY (workspace_id,department_id) REFERENCES public.employee_department(workspace_id,id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT sharing_ceiling CHECK (action IN ('project.read','task.read','run.read','customer.read','followup.read')
    AND ((scope='object' AND department_id IS NULL) OR (scope='department' AND department_id IS NOT NULL))
    AND decision_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'),
  CONSTRAINT sharing_validity CHECK (isfinite(valid_from) AND isfinite(expires_at) AND valid_from<expires_at
    AND (history_from IS NULL OR (action='run.read' AND isfinite(history_from) AND history_from<=valid_from))
    AND (revoked_at IS NULL OR (isfinite(revoked_at) AND revoked_at>=valid_from)))
);
CREATE UNIQUE INDEX employee_sharing_authority_decision ON public.employee_sharing_authority(workspace_id,decision_ref);
CREATE INDEX employee_sharing_authority_resource ON public.employee_sharing_authority(workspace_id,resource_id,action);
CREATE INDEX employee_sharing_authority_issuer ON public.employee_sharing_authority(workspace_id,issuer_id,revoked_at);

-- Record the actual duty after the source row has been registered. This
-- permits the project policy to require a specific existing authority even
-- during initialization. Any failed binding rolls back the source itself.
CREATE TABLE public.employee_sharing_binding (
  workspace_id uuid NOT NULL,
  authority_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  responsibility_version integer NOT NULL,
  task_responsibility_id uuid,
  engagement_id uuid,
  issuer_binding text NOT NULL,
  owner_binding text NOT NULL,
  PRIMARY KEY (workspace_id,authority_id),
  CONSTRAINT sharing_source FOREIGN KEY (workspace_id,authority_id)
    REFERENCES public.employee_sharing_authority(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT sharing_responsible FOREIGN KEY (workspace_id,owner_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT sharing_binding_shape CHECK (responsibility_version>0
    AND issuer_binding ~ '^[0-9a-f]{64}$' AND owner_binding ~ '^[0-9a-f]{64}$'
    AND (task_responsibility_id IS NULL OR engagement_id IS NULL))
);
CREATE INDEX employee_sharing_binding_owner ON public.employee_sharing_binding(workspace_id,owner_id);
CREATE INDEX employee_sharing_binding_engagement ON public.employee_sharing_binding(workspace_id,engagement_id);

CREATE TABLE public.employee_share_grant (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  authority_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  member_binding text NOT NULL,
  request_id uuid NOT NULL,
  task_grant_id uuid,
  valid_from timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  history_from timestamptz,
  revoked_at timestamptz,
  revocation_id uuid,
  PRIMARY KEY (workspace_id,id),
  CONSTRAINT share_grant_source FOREIGN KEY (workspace_id,authority_id)
    REFERENCES public.employee_sharing_binding(workspace_id,authority_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT share_grant_member FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT share_grant_task FOREIGN KEY (workspace_id,task_grant_id)
    REFERENCES public.employee_share_grant(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT share_grant_validity CHECK (member_binding ~ '^[0-9a-f]{64}$'
    AND isfinite(valid_from) AND isfinite(expires_at) AND valid_from<expires_at
    AND (history_from IS NULL OR (task_grant_id IS NOT NULL AND isfinite(history_from) AND history_from<=valid_from))
    AND ((revoked_at IS NULL AND revocation_id IS NULL) OR
         (revoked_at IS NOT NULL AND isfinite(revoked_at) AND revoked_at>=valid_from)))
);
CREATE UNIQUE INDEX employee_share_grant_active ON public.employee_share_grant(workspace_id,authority_id,membership_id)
  WHERE revoked_at IS NULL;
CREATE INDEX employee_share_grant_member ON public.employee_share_grant(workspace_id,membership_id,revoked_at);
CREATE INDEX employee_share_grant_task ON public.employee_share_grant(workspace_id,task_grant_id);

-- Approval and withdrawal share a durable request namespace. Neither
-- operation rewrites the source or any previous decision.
CREATE TABLE public.employee_sharing_decision (
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL,
  issuer_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  operation text NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,request_id),
  CONSTRAINT share_decision_issuer FOREIGN KEY (workspace_id,issuer_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT share_decision_grant FOREIGN KEY (workspace_id,grant_id)
    REFERENCES public.employee_share_grant(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT share_decision_shape CHECK (operation IN ('approve','revoke') AND isfinite(created_at)
    AND fingerprint ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX employee_sharing_decision_once ON public.employee_sharing_decision(workspace_id,grant_id,operation);

ALTER TABLE public.employee_sharing_authority ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_sharing_authority FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_sharing_binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_sharing_binding FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_share_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_share_grant FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_sharing_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_sharing_decision FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.employee_sharing_authority,public.employee_sharing_binding,
  public.employee_share_grant,public.employee_sharing_decision FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE POLICY sharing_authority_owner ON public.employee_sharing_authority TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY sharing_binding_owner ON public.employee_sharing_binding TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY share_grant_owner ON public.employee_share_grant TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY sharing_decision_owner ON public.employee_sharing_decision TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());

-- The existing purchase policies intentionally allow no general owner read.
-- A project key alone is insufficient. The current, scoped authority must
-- also exist. Preserve tenant_read, admin_count and all existing write ACLs.
CREATE FUNCTION public.employee_sharing_project_allowed(ws uuid, project uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT session_user IN (current_user,'gain_saas_app') AND ws=public.current_workspace_id()
    AND project::text=nullif(current_setting('app.employee_sharing_project',true),'')
    AND EXISTS (SELECT FROM public.employee_sharing_authority a
      WHERE a.workspace_id=ws AND a.resource_id=project AND a.action='project.read'
        AND a.revoked_at IS NULL AND a.valid_from<=clock_timestamp() AND a.expires_at>clock_timestamp())
$$;
REVOKE ALL ON FUNCTION public.employee_sharing_project_allowed(uuid,uuid) FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE POLICY sharing_project_evidence ON public.purchase_project FOR SELECT TO CURRENT_USER
  USING(public.employee_sharing_project_allowed(workspace_id,id));

-- A role change, a same-job move or a pause advances the authority clock.
-- Do not bind business access to unrelated employee management decisions.
CREATE FUNCTION public.employee_sharing_member(target uuid)
RETURNS TABLE(job text,department_id uuid,binding text)
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT CASE WHEN e.owner_membership_id=m.id THEN 'owner' ELSE m.position END,dept.id,
    encode(sha256(convert_to(jsonb_build_array(m.workspace_id,m.id,m.user_id,m.role,m.position,
      h.reference,om.request_id,dept.id,e.owner_membership_id,w.onboarding_company_id,
      extract(epoch FROM m.personal_authority_after),extract(epoch FROM u.personal_authority_after),
      extract(epoch FROM w.personal_authority_after))::text,'UTF8')),'hex')
  FROM public.membership m JOIN public.users u ON u.id=m.user_id
  JOIN public.workspace w ON w.id=m.workspace_id JOIN public.enterprise e ON e.workspace_id=w.id
  CROSS JOIN LATERAL public.app_employee_handover(m.id) h
  LEFT JOIN public.employee_organization_member om ON om.workspace_id=m.workspace_id
    AND om.membership_id=m.id AND om.handover_ref IS NOT DISTINCT FROM h.reference
  LEFT JOIN public.employee_department dept ON dept.workspace_id=om.workspace_id
    AND dept.id=om.department_id AND dept.disabled_at IS NULL
  WHERE m.workspace_id=public.current_workspace_id() AND m.id=target AND m.status='active' AND h.sole
    AND w.status='ACTIVE' AND w.onboarding_completed_at IS NOT NULL AND w.onboarding_company_id IS NOT NULL
    AND e.verification_status='verified' AND public.app_can_login_workspace(m.user_id,m.workspace_id)
    AND public.app_employee_organization_version(m.id) IS NOT NULL
$$;

CREATE FUNCTION public.employee_sharing_issuer() RETURNS uuid
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  SELECT a.owner_id FROM public.app_employee_authority() a
  CROSS JOIN LATERAL public.employee_sharing_member(a.owner_id) person
  WHERE person.job='owner' AND public.app_employee_undisputed()
    AND a.seat_limit>=(SELECT count(*) FROM public.membership m
      WHERE m.workspace_id=public.current_workspace_id() AND m.status NOT IN ('left','removed','departed','cancelled'))
    AND EXISTS (
      SELECT FROM public.enterprise_owner_activation origin
      JOIN public.enterprise_execution_clearance c ON c.reference=origin.reference AND c.workspace_id=origin.workspace_id
      JOIN public.admin_application_review r ON r.reference=c.reference
      WHERE c.workspace_id=public.current_workspace_id() AND c.executed_at IS NOT NULL AND c.revoked_at IS NULL
        AND c.previous_owner_id IS NULL AND c.owner_id=origin.membership_id
        AND r.stage='approved' AND btrim(r.subject_key)<>''
    )
$$;

-- Save and restore the transaction-local project selector. An exception
-- rolls back the statement and its local changes. Never trust a caller's
-- alleged resource owner or version.
CREATE FUNCTION public.employee_sharing_resource(kind text,resource uuid)
RETURNS TABLE(owner_id uuid,responsibility_version integer,task_responsibility_id uuid,
  engagement_id uuid,lookback_from timestamptz)
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  previous_project text := current_setting('app.employee_sharing_project',true);
BEGIN
  IF kind='project.read' THEN
    PERFORM set_config('app.employee_sharing_project',resource::text,true);
    RETURN QUERY SELECT p.owner_membership_id,p.version,NULL::uuid,NULL::uuid,NULL::timestamptz
      FROM public.purchase_project p JOIN public.workspace w ON w.id=p.workspace_id
      WHERE p.workspace_id=ws AND p.id=resource AND p.seller_company_id=w.onboarding_company_id
        AND p.owner_membership_id IS NOT NULL;
    PERFORM set_config('app.employee_sharing_project',coalesce(previous_project,''),true);
  ELSIF kind IN ('task.read','run.read') THEN
    RETURN QUERY SELECT r.owner_membership_id,r.version,r.id,NULL::uuid,r.lookback_from
      FROM public.employee_task_responsibility r WHERE r.workspace_id=ws AND r.task_id=resource
        AND r.ended_at IS NULL AND r.accepted_at<=clock_timestamp() AND r.lookback_from<=r.accepted_at;
  ELSIF kind IN ('customer.read','followup.read') THEN
    RETURN QUERY SELECT f.owner_membership_id,f.version,NULL::uuid,f.id,NULL::timestamptz
      FROM public.followup_engagement f JOIN public.workspace w ON w.id=f.workspace_id
      WHERE f.workspace_id=ws AND f.owner_membership_id IS NOT NULL
        AND (f.seller_company_id IS NULL OR f.seller_company_id=w.onboarding_company_id)
        AND f.state IN ('pending_contact','following_up','responded','opportunity')
        AND (f.hold_reason IS NULL OR f.hold_reason='live_qualification_required')
        AND ((kind='followup.read' AND f.id=resource) OR (kind='customer.read' AND f.id=(
          SELECT d.engagement_id FROM public.followup_delivery d WHERE d.workspace_id=ws
            AND d.id=resource AND d.icp_id=f.product_line_id AND d.valid_until>clock_timestamp()
        )));
  END IF;
END $$;

-- The issuer and employee operations serialize with the original lifecycle
-- writers. Resource triggers share the object lock to cover A -> B -> A,
-- including project changes for which the helper has no UPDATE policy.
CREATE FUNCTION public.lock_employee_sharing_resource(kind text,resource uuid) RETURNS void
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  SELECT pg_advisory_xact_lock(hashtext('employee-share-' ||
    CASE WHEN kind IN ('task.read','run.read') THEN 'task' ELSE kind END),
    hashtext(public.current_workspace_id()::text || '/' || resource::text))
$$;

CREATE FUNCTION public.guard_employee_sharing() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior public.employee_sharing_authority%ROWTYPE;
BEGIN
  IF TG_OP='DELETE' OR NEW.workspace_id IS DISTINCT FROM public.current_workspace_id()
    OR (TG_OP='UPDATE' AND TG_TABLE_NAME NOT IN ('employee_sharing_authority','employee_share_grant'))
    THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_HISTORY_IMMUTABLE'; END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
       OR (to_jsonb(NEW)-'revoked_at'-'revocation_id') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at'-'revocation_id')
      THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_HISTORY_IMMUTABLE'; END IF;
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME='employee_sharing_authority' THEN
    IF session_user IN ('gain_saas_app','gain_saas_admin') OR NEW.revoked_at IS NOT NULL
      OR current_setting('transaction_isolation')<>'read committed'
      THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_AUTHORITY_INVALID'; END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
    PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(NEW.workspace_id::text));
    SELECT * INTO prior FROM public.employee_sharing_authority a
      WHERE a.workspace_id=NEW.workspace_id AND a.decision_ref=NEW.decision_ref;
    IF FOUND THEN
      IF (prior.issuer_id,prior.action,prior.resource_id,prior.scope,prior.department_id,prior.expires_at,prior.history_from)
          IS DISTINCT FROM (NEW.issuer_id,NEW.action,NEW.resource_id,NEW.scope,NEW.department_id,NEW.expires_at,NEW.history_from)
        THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_DECISION_CONFLICT'; END IF;
      RETURN NULL;
    END IF;
    PERFORM public.lock_employee_sharing_resource(NEW.action,NEW.resource_id);
    NEW.valid_from := clock_timestamp();
    IF (NEW.issuer_id=public.employee_sharing_issuer() AND NEW.action IN
            ('task.read','run.read','project.read','customer.read','followup.read')
        AND NEW.decision_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
        AND ((NEW.scope='object' AND NEW.department_id IS NULL) OR
          (NEW.scope='department' AND NEW.department_id IS NOT NULL AND EXISTS (
            SELECT FROM public.employee_department d WHERE d.workspace_id=NEW.workspace_id
              AND d.id=NEW.department_id AND d.disabled_at IS NULL)))
        AND isfinite(NEW.expires_at) AND NEW.expires_at>NEW.valid_from
        AND (NEW.history_from IS NULL OR (NEW.action='run.read' AND isfinite(NEW.history_from)
          AND NEW.history_from<=NEW.valid_from))) IS NOT TRUE
      THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_AUTHORITY_INVALID'; END IF;
  ELSIF TG_TABLE_NAME IN ('employee_share_grant','employee_sharing_decision')
      AND session_user<>'gain_saas_app' THEN
    RAISE EXCEPTION 'EMPLOYEE_SHARING_APPROVAL_REQUIRED';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.bind_employee_sharing_authority() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE duty record; principal uuid;
BEGIN
  SELECT * INTO duty FROM public.employee_sharing_resource(NEW.action,NEW.resource_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_AUTHORITY_INVALID'; END IF;
  IF duty.engagement_id IS NOT NULL AND NEW.action='customer.read' THEN
    PERFORM public.lock_employee_sharing_resource('followup.read',duty.engagement_id);
    SELECT * INTO duty FROM public.employee_sharing_resource(NEW.action,NEW.resource_id);
    IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_AUTHORITY_INVALID'; END IF;
  END IF;
  FOR principal IN SELECT m.user_id FROM public.membership m JOIN public.users u ON u.id=m.user_id
      JOIN public.workspace w ON w.id=m.workspace_id
      WHERE m.workspace_id=NEW.workspace_id AND m.id IN (NEW.issuer_id,duty.owner_id)
      ORDER BY m.user_id FOR SHARE OF m,u,w
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('employee-organization-user'),hashtext(principal::text));
  END LOOP;
  INSERT INTO public.employee_sharing_binding(workspace_id,authority_id,owner_id,responsibility_version,
      task_responsibility_id,engagement_id,issuer_binding,owner_binding)
    SELECT NEW.workspace_id,NEW.id,duty.owner_id,duty.responsibility_version,
        duty.task_responsibility_id,duty.engagement_id,issuer.binding,person.binding
      FROM public.employee_sharing_member(NEW.issuer_id) issuer
      CROSS JOIN public.employee_sharing_member(duty.owner_id) person
      WHERE issuer.job='owner' AND (NEW.scope='object' OR NEW.department_id=person.department_id)
        AND (NEW.history_from IS NULL OR NEW.history_from>=duty.lookback_from)
        AND NEW.expires_at>clock_timestamp();
  IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_SHARING_AUTHORITY_INVALID'; END IF;
  RETURN NULL;
END $$;

-- A withdrawn source closes all of its grants. A withdrawn task permission
-- closes only the run permissions bound to that exact approval.
CREATE FUNCTION public.cascade_employee_share_revocation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='employee_sharing_authority' THEN
    UPDATE public.employee_share_grant SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND authority_id=OLD.id AND revoked_at IS NULL;
  ELSIF OLD.task_grant_id IS NULL THEN
    UPDATE public.employee_share_grant SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND task_grant_id=OLD.id AND revoked_at IS NULL;
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.retire_employee_share_member(ws uuid,target uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior_scope text := current_setting('app.current_workspace_id',true);
BEGIN
  PERFORM set_config('app.current_workspace_id',ws::text,true);
  UPDATE public.employee_sharing_authority a SET revoked_at=clock_timestamp()
    WHERE a.workspace_id=ws AND a.revoked_at IS NULL AND (a.issuer_id=target OR EXISTS (
      SELECT FROM public.employee_sharing_binding b WHERE b.workspace_id=ws AND b.authority_id=a.id AND b.owner_id=target));
  UPDATE public.employee_share_grant SET revoked_at=clock_timestamp()
    WHERE workspace_id=ws AND membership_id=target AND revoked_at IS NULL;
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
END $$;

-- Reactivation never reopens a past decision. Derive each scope from the
-- affected row rather than the caller, including cross-company disputes.
CREATE FUNCTION public.retire_employee_shares() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  ws uuid;
  affected record;
  prior_scope text := current_setting('app.current_workspace_id',true);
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
      UPDATE public.employee_sharing_authority SET revoked_at=clock_timestamp()
        WHERE workspace_id=ws AND revoked_at IS NULL;
    END LOOP;
    PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
    RETURN NULL;
  ELSIF TG_TABLE_NAME='membership' THEN
    IF TG_OP='UPDATE' AND (OLD.workspace_id,OLD.user_id,OLD.role,OLD.position,OLD.status,OLD.employee_name,
        OLD.personal_authority_after) IS DISTINCT FROM
        (NEW.workspace_id,NEW.user_id,NEW.role,NEW.position,NEW.status,NEW.employee_name,NEW.personal_authority_after)
      THEN PERFORM public.retire_employee_share_member(OLD.workspace_id,OLD.id); END IF;
    IF NEW.status NOT IN ('left','removed','departed','cancelled') THEN
      PERFORM pg_advisory_xact_lock(hashtext('employee-organization-user'),hashtext(NEW.user_id::text));
      FOR affected IN SELECT id,workspace_id FROM public.membership WHERE user_id=NEW.user_id AND id<>NEW.id LOOP
        PERFORM public.retire_employee_share_member(affected.workspace_id,affected.id);
      END LOOP;
    END IF;
    RETURN NULL;
  ELSIF TG_TABLE_NAME='users' THEN
    IF (OLD.status,OLD.email,OLD.password_hash,OLD.personal_authority_after)
        IS DISTINCT FROM (NEW.status,NEW.email,NEW.password_hash,NEW.personal_authority_after) THEN
      FOR affected IN SELECT id,workspace_id FROM public.membership WHERE user_id=OLD.id LOOP
        PERFORM public.retire_employee_share_member(affected.workspace_id,affected.id);
      END LOOP;
    END IF;
    RETURN NULL;
  ELSIF TG_TABLE_NAME='employee_activation' THEN
    IF TG_OP='DELETE' OR (OLD.user_id,OLD.membership_id,OLD.workspace_id,OLD.activated_at,OLD.revoked_at)
        IS DISTINCT FROM (NEW.user_id,NEW.membership_id,NEW.workspace_id,NEW.activated_at,NEW.revoked_at)
      THEN PERFORM public.retire_employee_share_member(OLD.workspace_id,OLD.membership_id); END IF;
    RETURN NULL;
  ELSIF TG_TABLE_NAME='workspace' THEN
    IF (OLD.status,OLD.onboarding_completed_at,OLD.onboarding_company_id,OLD.personal_authority_after)
        IS NOT DISTINCT FROM (NEW.status,NEW.onboarding_completed_at,NEW.onboarding_company_id,NEW.personal_authority_after)
      THEN RETURN NULL; END IF;
    ws := OLD.id;
  ELSE
    ws := OLD.workspace_id;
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
  END IF;
  PERFORM set_config('app.current_workspace_id',ws::text,true);
  UPDATE public.employee_sharing_authority SET revoked_at=clock_timestamp()
    WHERE workspace_id=ws AND revoked_at IS NULL;
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
  RETURN NULL;
END $$;

CREATE FUNCTION public.retire_employee_share_duty() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior_scope text := current_setting('app.current_workspace_id',true);
BEGIN
  IF TG_TABLE_NAME='purchase_project' THEN
    -- Do not use project.version as a duty epoch. Editing next_step also
    -- increments it. Actual owner and seller changes retire the snapshot.
    IF TG_OP='UPDATE' AND (OLD.workspace_id,OLD.id,OLD.owner_membership_id,OLD.seller_company_id)
        IS NOT DISTINCT FROM (NEW.workspace_id,NEW.id,NEW.owner_membership_id,NEW.seller_company_id)
      THEN RETURN NULL; END IF;
    PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
    PERFORM public.lock_employee_sharing_resource('project.read',OLD.id);
    UPDATE public.employee_sharing_authority SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND resource_id=OLD.id AND action='project.read' AND revoked_at IS NULL;
  ELSIF TG_TABLE_NAME='purchase_mode' THEN
    IF TG_OP='UPDATE' AND (OLD.workspace_id,OLD.seller_company_id,OLD.mode)
        IS NOT DISTINCT FROM (NEW.workspace_id,NEW.seller_company_id,NEW.mode) THEN RETURN NULL; END IF;
    PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
    UPDATE public.employee_sharing_authority SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND action='project.read' AND revoked_at IS NULL;
  ELSIF TG_TABLE_NAME='employee_task_responsibility' THEN
    PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
    PERFORM public.lock_employee_sharing_resource('task.read',OLD.task_id);
    UPDATE public.employee_sharing_authority SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND resource_id=OLD.task_id AND action IN ('task.read','run.read')
        AND revoked_at IS NULL;
  ELSIF TG_TABLE_NAME='followup_delivery' THEN
    IF TG_OP='UPDATE' AND (OLD.workspace_id,OLD.id,OLD.engagement_id,OLD.qualified_lead_id,
        OLD.qualification_event_id,OLD.icp_id,OLD.lead_id,OLD.valid_until)
        IS NOT DISTINCT FROM (NEW.workspace_id,NEW.id,NEW.engagement_id,NEW.qualified_lead_id,
        NEW.qualification_event_id,NEW.icp_id,NEW.lead_id,NEW.valid_until) THEN RETURN NULL; END IF;
    PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
    PERFORM public.lock_employee_sharing_resource('customer.read',OLD.id);
    UPDATE public.employee_sharing_authority SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND resource_id=OLD.id AND action='customer.read' AND revoked_at IS NULL;
  ELSE
    IF TG_OP='UPDATE' AND (OLD.workspace_id,OLD.id,OLD.owner_membership_id,OLD.product_line_id,
          OLD.buyer_company_id,OLD.seller_company_id) IS NOT DISTINCT FROM
          (NEW.workspace_id,NEW.id,NEW.owner_membership_id,NEW.product_line_id,NEW.buyer_company_id,NEW.seller_company_id)
        AND NEW.state IN ('pending_contact','following_up','responded','opportunity')
        AND (NEW.hold_reason IS NULL OR NEW.hold_reason='live_qualification_required')
      THEN RETURN NULL; END IF;
    PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
    PERFORM public.lock_employee_sharing_resource('followup.read',OLD.id);
    UPDATE public.employee_sharing_authority a SET revoked_at=clock_timestamp()
      FROM public.employee_sharing_binding b
      WHERE a.workspace_id=OLD.workspace_id AND b.workspace_id=a.workspace_id AND b.authority_id=a.id
        AND b.engagement_id=OLD.id AND a.revoked_at IS NULL;
  END IF;
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.employee_sharing_member(uuid),public.employee_sharing_issuer(),
  public.employee_sharing_resource(text,uuid),public.lock_employee_sharing_resource(text,uuid),
  public.guard_employee_sharing(),public.bind_employee_sharing_authority(),
  public.cascade_employee_share_revocation(),public.retire_employee_share_member(uuid,uuid),
  public.retire_employee_shares(),public.retire_employee_share_duty() FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER protect_sharing_authority BEFORE INSERT OR UPDATE OR DELETE ON public.employee_sharing_authority
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_sharing();
CREATE TRIGGER bind_sharing_authority AFTER INSERT ON public.employee_sharing_authority
  FOR EACH ROW EXECUTE FUNCTION public.bind_employee_sharing_authority();
CREATE TRIGGER protect_sharing_binding BEFORE INSERT OR UPDATE OR DELETE ON public.employee_sharing_binding
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_sharing();
CREATE TRIGGER protect_share_grant BEFORE INSERT OR UPDATE OR DELETE ON public.employee_share_grant
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_sharing();
CREATE TRIGGER protect_sharing_decision BEFORE INSERT OR UPDATE OR DELETE ON public.employee_sharing_decision
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_sharing();
CREATE TRIGGER cascade_sharing_authority AFTER UPDATE ON public.employee_sharing_authority
  FOR EACH ROW EXECUTE FUNCTION public.cascade_employee_share_revocation();
CREATE TRIGGER cascade_share_grant AFTER UPDATE ON public.employee_share_grant
  FOR EACH ROW EXECUTE FUNCTION public.cascade_employee_share_revocation();
CREATE TRIGGER retire_sharing_dispute AFTER INSERT OR UPDATE ON public.admin_application_review
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_shares();
CREATE TRIGGER retire_sharing_appointment AFTER INSERT OR UPDATE ON public.membership
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_shares();
CREATE TRIGGER retire_sharing_account AFTER UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_shares();
CREATE TRIGGER retire_sharing_workspace AFTER UPDATE ON public.workspace
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_shares();
CREATE TRIGGER retire_sharing_enterprise AFTER UPDATE ON public.enterprise
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_shares();
CREATE TRIGGER retire_sharing_owner_activation AFTER UPDATE OR DELETE ON public.enterprise_owner_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_shares();
CREATE TRIGGER retire_sharing_employee_activation AFTER UPDATE OR DELETE ON public.employee_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_shares();
CREATE TRIGGER retire_sharing_policy AFTER UPDATE OR DELETE ON public.workspace_employee_policy
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_shares();
CREATE TRIGGER retire_sharing_project AFTER UPDATE OR DELETE ON public.purchase_project
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_share_duty();
CREATE TRIGGER retire_sharing_mode AFTER UPDATE OR DELETE ON public.purchase_mode
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_share_duty();
CREATE TRIGGER retire_sharing_task AFTER UPDATE OR DELETE ON public.employee_task_responsibility
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_share_duty();
CREATE TRIGGER retire_sharing_engagement AFTER UPDATE OR DELETE ON public.followup_engagement
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_share_duty();
CREATE TRIGGER retire_sharing_delivery AFTER UPDATE OR DELETE ON public.followup_delivery
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_share_duty();

-- Re-check both appointments, department, company, action and responsibility
-- before every projection. A task has a real duty version. Projects and
-- engagements have content versions, so their duty triggers guard ABA.
CREATE FUNCTION public.employee_sharing_sources(candidate uuid,recipient uuid)
RETURNS TABLE(authority_id uuid,issuer_id uuid,action text,resource_id uuid,owner_id uuid,
  scope text,department_id uuid,valid_from timestamptz,expires_at timestamptz,history_from timestamptz,
  task_responsibility_id uuid,version text)
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  WITH principal AS MATERIALIZED (SELECT public.employee_sharing_issuer() AS id),
  selected AS MATERIALIZED (
    SELECT a.* FROM public.employee_sharing_authority a CROSS JOIN principal p
    WHERE a.workspace_id=public.current_workspace_id() AND a.issuer_id=p.id AND a.revoked_at IS NULL
      AND (candidate IS NULL OR a.id=candidate) AND a.valid_from<=clock_timestamp() AND a.expires_at>clock_timestamp()
      AND (recipient IS NULL OR EXISTS (
        SELECT FROM public.employee_share_grant g WHERE g.workspace_id=a.workspace_id
          AND g.authority_id=a.id AND g.membership_id=recipient AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
      ))
  )
  SELECT a.id,a.issuer_id,a.action,a.resource_id,b.owner_id,a.scope,a.department_id,
    a.valid_from,a.expires_at,a.history_from,b.task_responsibility_id,
    encode(sha256(convert_to(jsonb_build_array(a.workspace_id,a.id,a.issuer_id,b.issuer_binding,
      b.owner_id,b.owner_binding,b.responsibility_version,b.task_responsibility_id,b.engagement_id,
      a.resource_id,a.action,a.scope,a.department_id,extract(epoch FROM a.expires_at),
      extract(epoch FROM a.history_from),changes.stamp)::text,'UTF8')),'hex')
  FROM selected a
  JOIN public.employee_sharing_binding b ON b.workspace_id=a.workspace_id AND b.authority_id=a.id
  CROSS JOIN LATERAL public.employee_sharing_resource(a.action,a.resource_id) duty
  CROSS JOIN LATERAL public.employee_sharing_member(a.issuer_id) issuer
  CROSS JOIN LATERAL public.employee_sharing_member(b.owner_id) person
  CROSS JOIN LATERAL (
    SELECT jsonb_build_array(count(*),count(g.revoked_at)) AS stamp
    FROM public.employee_share_grant g WHERE g.workspace_id=a.workspace_id AND g.authority_id=a.id
  ) changes
  WHERE issuer.job='owner' AND issuer.binding=b.issuer_binding AND person.binding=b.owner_binding
    AND b.owner_id=duty.owner_id AND b.engagement_id IS NOT DISTINCT FROM duty.engagement_id
    AND b.task_responsibility_id IS NOT DISTINCT FROM duty.task_responsibility_id
    AND (b.task_responsibility_id IS NULL OR duty.responsibility_version=b.responsibility_version)
    AND (a.history_from IS NULL OR a.history_from>=duty.lookback_from)
    AND (a.scope='object' OR (person.department_id=a.department_id AND a.scope='department'))
$$;

CREATE FUNCTION public.employee_share_revision(grant_id uuid,request_id uuid,binding text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(grant_id,request_id,binding)::text,'UTF8')),'hex')
$$;

-- Resolve a run against the actual task grant that authorized it. A new
-- grant on the same task never substitutes for a withdrawn parent.
CREATE FUNCTION public.employee_live_shares(recipient uuid)
RETURNS TABLE(grant_id uuid,authority_id uuid,membership_id uuid,action text,resource_id uuid,owner_id uuid,
  scope text,valid_from timestamptz,expires_at timestamptz,history_from timestamptz,revision text,grant_version text)
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  WITH active AS MATERIALIZED (
    SELECT g.id,g.authority_id,g.membership_id,a.action,a.resource_id,a.owner_id,a.scope,a.department_id,
      a.task_responsibility_id,g.task_grant_id,g.valid_from,g.expires_at,g.history_from,
      public.employee_share_revision(g.id,g.request_id,g.member_binding) AS grant_version,
      encode(sha256(convert_to(jsonb_build_array(g.id,g.authority_id,g.request_id,g.member_binding,
        g.task_grant_id,a.resource_id,a.owner_id,a.task_responsibility_id,extract(epoch FROM g.valid_from),
        extract(epoch FROM g.expires_at),extract(epoch FROM g.history_from))::text,'UTF8')),'hex') AS revision
    FROM public.employee_sharing_sources(NULL,recipient) a
    JOIN public.employee_share_grant g ON g.workspace_id=public.current_workspace_id() AND g.authority_id=a.authority_id
    CROSS JOIN LATERAL public.employee_sharing_member(g.membership_id) person
    WHERE g.revoked_at IS NULL AND (recipient IS NULL OR g.membership_id=recipient)
      AND g.valid_from>=a.valid_from AND g.valid_from<=clock_timestamp()
      AND g.expires_at<=a.expires_at AND g.expires_at>clock_timestamp()
      AND g.member_binding=person.binding AND g.membership_id<>a.issuer_id
      AND (g.membership_id<>a.owner_id OR (a.action='followup.read' AND person.job='sales'))
      AND ((a.scope='object' AND person.job='sales') OR
        (a.scope='department' AND person.job='supervisor' AND person.department_id=a.department_id))
      AND (g.history_from IS NULL OR (a.action='run.read' AND g.history_from>=a.history_from))
  )
  SELECT g.id,g.authority_id,g.membership_id,g.action,g.resource_id,g.owner_id,g.scope,
    g.valid_from,g.expires_at,g.history_from,g.revision,g.grant_version
  FROM active g
  WHERE g.expires_at>clock_timestamp() AND
    ((g.action<>'run.read' AND g.task_grant_id IS NULL) OR
     (g.action='run.read' AND EXISTS (
        SELECT FROM active t WHERE t.id=g.task_grant_id AND t.action='task.read' AND t.resource_id=g.resource_id
          AND t.membership_id=g.membership_id AND t.owner_id=g.owner_id AND t.scope=g.scope
          AND t.department_id IS NOT DISTINCT FROM g.department_id
          AND t.task_responsibility_id=g.task_responsibility_id
          AND t.valid_from<=g.valid_from AND t.expires_at>=g.expires_at
     )))
$$;

CREATE FUNCTION public.employee_sharing_actor(actor uuid,jti text)
RETURNS TABLE(issuer_id uuid,deadline timestamptz)
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  SELECT m.id,s.expires_at AT TIME ZONE 'UTC'
  FROM public.membership m JOIN public.users u ON u.id=m.user_id
  JOIN public.workspace w ON w.id=m.workspace_id JOIN public.session s ON s.workspace_id=w.id
  WHERE session_user='gain_saas_app' AND w.id=public.current_workspace_id()
    AND m.id=public.employee_sharing_issuer() AND m.user_id=actor AND m.role='admin' AND m.status='active'
    AND w.status='ACTIVE' AND u.status='active' AND btrim(u.password_hash)<>''
    AND s.jti=$2 AND s.realm='tenant' AND s.subject_type='user' AND s.subject_id=actor::text
    AND s.revoked_at IS NULL AND isfinite(s.expires_at) AND s.expires_at AT TIME ZONE 'UTC'>clock_timestamp()
    AND (m.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>m.personal_authority_after)
    AND (u.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>u.personal_authority_after)
    AND (w.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>w.personal_authority_after)
  FOR SHARE OF m,u,w,s
$$;

CREATE FUNCTION public.app_employee_sharing_enrolled() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT session_user='gain_saas_app' AND EXISTS (SELECT FROM public.employee_sharing_authority
    WHERE workspace_id=public.current_workspace_id())
$$;

CREATE FUNCTION public.app_employee_visible_shares(p_member uuid)
RETURNS TABLE(grant_id uuid,action text,resource_id uuid,owner_id uuid,valid_from timestamptz,
  expires_at timestamptz,revision text,scope text,history_from timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT g.grant_id,g.action,g.resource_id,g.owner_id,g.valid_from,g.expires_at,g.revision,g.scope,g.history_from
  FROM public.employee_live_shares(p_member) g
  WHERE session_user='gain_saas_app' AND g.membership_id=p_member AND g.expires_at>clock_timestamp()
$$;

CREATE FUNCTION public.app_employee_share_catalog(p_actor uuid,p_jti text)
RETURNS TABLE(authority_id uuid,action text,resource_id uuid,owner_id uuid,scope text,department_id uuid,
  valid_from timestamptz,expires_at timestamptz,version text,grant_id uuid,membership_id uuid,
  grant_expires_at timestamptz,grant_version text,history_from timestamptz,grant_history_from timestamptz,
  can_approve boolean,grant_valid_from timestamptz)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH actor AS MATERIALIZED (SELECT * FROM public.employee_sharing_actor(p_actor,p_jti))
  SELECT a.authority_id,a.action,a.resource_id,a.owner_id,a.scope,a.department_id,a.valid_from,a.expires_at,
    a.version,g.grant_id,g.membership_id,g.expires_at,g.grant_version,a.history_from,g.history_from,true,g.valid_from
  FROM actor x JOIN public.employee_sharing_sources(NULL,NULL) a ON a.issuer_id=x.issuer_id
  LEFT JOIN public.employee_live_shares(NULL) g ON g.authority_id=a.authority_id
  WHERE x.deadline>clock_timestamp() AND a.expires_at>clock_timestamp()
$$;

-- No application function can create a source, change its limits or choose
-- a different action or resource. Both versions are checked under lock.
CREATE FUNCTION public.app_employee_share(p_actor uuid,p_jti text,p_request uuid,p_operation text,
  p_authority uuid,p_target uuid,p_grant uuid,p_expires timestamptz,p_reason text,p_version text,
  p_member_version text,p_history_from timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  issuer uuid;
  deadline timestamptz;
  fingerprint_value text;
  old_decision public.employee_sharing_decision%ROWTYPE;
  assigned public.employee_share_grant%ROWTYPE;
  basis public.employee_sharing_authority%ROWTYPE;
  fact public.employee_sharing_binding%ROWTYPE;
  person record;
  principal uuid;
  paired uuid;
  granted_at timestamptz;
  invalid constant jsonb := '{"code":"VALIDATION_ERROR"}';
  denied constant jsonb := '{"code":"EMPLOYEE_SHARING_DENIED"}';
  changed constant jsonb := '{"code":"SHARING_CHANGED"}';
  pending constant jsonb := '{"code":"COMPANY_ACCESS_PENDING"}';
BEGIN
  IF ws IS NULL OR session_user<>'gain_saas_app' OR current_setting('transaction_isolation')<>'read committed'
     OR p_actor IS NULL OR p_jti IS NULL OR p_jti='' THEN RETURN pending; END IF;
  IF (p_request IS NOT NULL AND p_version ~ '^[0-9a-f]{64}$'
      AND p_reason=btrim(p_reason) AND char_length(p_reason) BETWEEN 1 AND 200 AND p_reason !~ '[[:cntrl:]]'
      AND ((p_operation='approve' AND p_grant IS NULL AND p_authority IS NOT NULL AND p_target IS NOT NULL
        AND p_member_version ~ '^[0-9a-f]{64}$' AND isfinite(p_expires)
        AND (p_history_from IS NULL OR isfinite(p_history_from)))
      OR (p_operation='revoke' AND p_grant IS NOT NULL AND p_authority IS NULL AND p_target IS NULL
        AND p_member_version IS NULL AND p_expires IS NULL AND p_history_from IS NULL))) IS NOT TRUE
    THEN RETURN invalid; END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(ws::text));
  SELECT x.issuer_id,x.deadline INTO issuer,deadline FROM public.employee_sharing_actor(p_actor,p_jti) x;
  IF issuer IS NULL OR deadline<=clock_timestamp() THEN RETURN pending; END IF;
  fingerprint_value := encode(sha256(convert_to(jsonb_build_array(ws,p_actor,issuer,p_request,p_operation,
    p_authority,p_target,p_grant,extract(epoch FROM p_expires),p_reason,p_version,p_member_version,
    extract(epoch FROM p_history_from))::text,'UTF8')),'hex');
  SELECT * INTO old_decision FROM public.employee_sharing_decision d
    WHERE d.workspace_id=ws AND d.request_id=p_request;
  IF FOUND AND (old_decision.fingerprint<>fingerprint_value OR old_decision.issuer_id<>issuer)
    THEN RETURN '{"code":"REQUEST_CONFLICT"}'::jsonb; END IF;
  IF p_target=issuer THEN RETURN denied; END IF;

  -- Resolve revocation by the original approval alone. Withdrawal must not
  -- depend on the recipient having retained the old business entitlement.
  IF p_operation='revoke' OR old_decision.grant_id IS NOT NULL THEN
    SELECT * INTO assigned FROM public.employee_share_grant g
      WHERE g.workspace_id=ws AND g.id=coalesce(old_decision.grant_id,p_grant);
    IF NOT FOUND THEN RETURN changed; END IF;
  END IF;
  SELECT * INTO basis FROM public.employee_sharing_authority a
    WHERE a.workspace_id=ws AND a.id=coalesce(p_authority,assigned.authority_id);
  IF NOT FOUND OR basis.issuer_id<>issuer THEN RETURN changed; END IF;
  SELECT * INTO fact FROM public.employee_sharing_binding b WHERE b.workspace_id=ws AND b.authority_id=basis.id;
  IF NOT FOUND THEN RETURN changed; END IF;
  PERFORM public.lock_employee_sharing_resource(basis.action,basis.resource_id);
  IF basis.action='customer.read' THEN
    PERFORM public.lock_employee_sharing_resource('followup.read',fact.engagement_id);
  END IF;
  FOR principal IN SELECT m.user_id FROM public.membership m JOIN public.users u ON u.id=m.user_id
      WHERE m.workspace_id=ws AND m.id IN (issuer,fact.owner_id,coalesce(p_target,assigned.membership_id))
      ORDER BY m.user_id FOR SHARE OF m,u
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('employee-organization-user'),hashtext(principal::text));
  END LOOP;
  PERFORM FROM public.employee_activation a WHERE a.workspace_id=ws
    AND a.membership_id IN (issuer,fact.owner_id,coalesce(p_target,assigned.membership_id))
    ORDER BY a.membership_id FOR SHARE;
  SELECT * INTO basis FROM public.employee_sharing_authority a
    WHERE a.workspace_id=ws AND a.id=coalesce(p_authority,assigned.authority_id) FOR SHARE;
  IF NOT FOUND OR basis.issuer_id<>issuer OR public.employee_sharing_issuer() IS DISTINCT FROM issuer
      OR deadline<=clock_timestamp() THEN RETURN pending; END IF;

  IF old_decision.grant_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT FROM public.employee_sharing_sources(basis.id,NULL))
      OR NOT EXISTS (SELECT FROM public.employee_sharing_member(assigned.membership_id) m
        WHERE m.binding=assigned.member_binding)
      OR (p_operation='approve' AND NOT EXISTS (
        SELECT FROM public.employee_live_shares(p_target) g WHERE g.grant_id=old_decision.grant_id))
      OR (p_operation='revoke' AND assigned.revocation_id IS DISTINCT FROM p_request)
      THEN RETURN denied; END IF;
    IF deadline<=clock_timestamp() THEN RETURN pending; END IF;
    RETURN jsonb_build_object('id',old_decision.grant_id,'replayed',true);
  END IF;

  IF p_operation='revoke' THEN
    UPDATE public.employee_share_grant g SET revoked_at=clock_timestamp(),revocation_id=p_request
      WHERE g.workspace_id=ws AND g.id=p_grant AND g.revoked_at IS NULL
        AND public.employee_share_revision(g.id,g.request_id,g.member_binding)=p_version
      RETURNING * INTO assigned;
    IF NOT FOUND THEN RETURN changed; END IF;
  ELSE
    IF NOT EXISTS (SELECT FROM public.employee_sharing_sources(basis.id,NULL) a WHERE a.version=p_version)
      OR p_member_version IS DISTINCT FROM public.app_employee_organization_version(p_target)
      OR p_expires<=clock_timestamp() THEN RETURN changed; END IF;
    SELECT * INTO person FROM public.employee_sharing_member(p_target);
    IF NOT FOUND THEN RETURN changed; END IF;
    IF ((basis.scope='object' AND person.job='sales') OR (basis.scope='department' AND person.job='supervisor'
          AND person.department_id=basis.department_id)) IS NOT TRUE
      OR (p_target=fact.owner_id AND NOT (basis.action='followup.read' AND person.job='sales'))
      OR p_expires>basis.expires_at OR (p_history_from IS NOT NULL AND
        (basis.action<>'run.read' OR basis.history_from IS NULL OR p_history_from<basis.history_from
          OR p_history_from>clock_timestamp())) THEN RETURN denied; END IF;
    IF basis.action='run.read' THEN
      SELECT g.grant_id INTO paired FROM public.employee_live_shares(p_target) g
        WHERE g.resource_id=basis.resource_id AND g.action='task.read' AND g.scope=basis.scope
          AND g.owner_id=fact.owner_id AND g.expires_at>=p_expires
        ORDER BY g.expires_at DESC,g.grant_id LIMIT 1;
      IF NOT FOUND THEN RETURN denied; END IF;
      -- Lock the matched task source as well as its grant. Its external
      -- revocation must either win before approval or retire this child.
      PERFORM FROM public.employee_share_grant g JOIN public.employee_sharing_authority a
        ON a.workspace_id=g.workspace_id AND a.id=g.authority_id
        WHERE g.workspace_id=ws AND g.id=paired AND g.revoked_at IS NULL AND a.revoked_at IS NULL
          AND g.expires_at>=p_expires AND a.expires_at>=p_expires FOR SHARE OF a,g;
      IF NOT FOUND THEN RETURN denied; END IF;
    END IF;
    IF EXISTS (SELECT FROM public.employee_live_shares(p_target) g
      WHERE g.action=basis.action AND g.resource_id=basis.resource_id) THEN RETURN changed; END IF;
    granted_at := clock_timestamp();
    IF p_expires<=granted_at THEN RETURN changed; END IF;
    UPDATE public.employee_share_grant SET revoked_at=granted_at
      WHERE workspace_id=ws AND authority_id=basis.id AND membership_id=p_target
        AND revoked_at IS NULL AND expires_at<=granted_at;
    INSERT INTO public.employee_share_grant(workspace_id,authority_id,membership_id,member_binding,
        request_id,task_grant_id,valid_from,expires_at,history_from)
      VALUES(ws,basis.id,p_target,person.binding,p_request,paired,granted_at,p_expires,p_history_from)
      RETURNING * INTO assigned;
  END IF;
  INSERT INTO public.employee_sharing_decision(workspace_id,request_id,issuer_id,grant_id,operation,fingerprint)
    VALUES(ws,p_request,issuer,assigned.id,p_operation,fingerprint_value);
  INSERT INTO public.audit_log(id,realm,actor_id,workspace_id,action,target,detail,at)
    VALUES(gen_random_uuid(),'tenant',p_actor::text,ws,'enterprise.sharing.' || p_operation,
      assigned.id::text,jsonb_build_object('requestId',p_request,'actorMembershipId',issuer,
        'authorityId',basis.id,'action',basis.action,'resourceId',basis.resource_id,'scope',basis.scope,
        'departmentId',basis.department_id,'membershipId',assigned.membership_id,'ownerMembershipId',fact.owner_id,
        'responsibilityVersion',fact.responsibility_version,'validFrom',assigned.valid_from,
        'expiresAt',assigned.expires_at,'historyFrom',assigned.history_from,'reason',p_reason),
      clock_timestamp() AT TIME ZONE 'UTC');
  IF deadline<=clock_timestamp() THEN RAISE SQLSTATE 'P0403'; END IF;
  IF p_operation='approve' AND NOT EXISTS (
    SELECT FROM public.employee_live_shares(p_target) g WHERE g.grant_id=assigned.id AND g.expires_at>clock_timestamp()
  ) THEN RAISE SQLSTATE 'P0409'; END IF;
  RETURN jsonb_build_object('id',assigned.id,'replayed',false);
EXCEPTION
  WHEN SQLSTATE 'P0403' THEN RETURN pending;
  WHEN SQLSTATE 'P0409' THEN RETURN changed;
END $$;
REVOKE ALL ON FUNCTION public.employee_sharing_sources(uuid,uuid),public.employee_share_revision(uuid,uuid,text),
  public.employee_live_shares(uuid),public.employee_sharing_actor(uuid,text),
  public.app_employee_sharing_enrolled(),public.app_employee_visible_shares(uuid),
  public.app_employee_share_catalog(uuid,text),
  public.app_employee_share(uuid,text,uuid,text,uuid,uuid,uuid,timestamptz,text,text,text,timestamptz)
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
GRANT EXECUTE ON FUNCTION public.app_employee_sharing_enrolled(),public.app_employee_visible_shares(uuid),
  public.app_employee_share_catalog(uuid,text),
  public.app_employee_share(uuid,text,uuid,text,uuid,uuid,uuid,timestamptz,text,text,text,timestamptz)
  TO gain_saas_app;
COMMIT;
