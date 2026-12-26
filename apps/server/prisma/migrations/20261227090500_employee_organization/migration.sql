BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- This writer uses the same, existing authority as the login and task helpers.
-- Keep the expansion atomic. Neither historical roles nor task owners are grants.
DO $$
BEGIN
  IF current_user IN ('gain_saas_app','gain_saas_admin')
    OR session_user IN ('gain_saas_app','gain_saas_admin')
    OR EXISTS (
      SELECT FROM (VALUES
        ('membership','membership_definer_helper_select'),
        ('admin_application_review','review_definer'),
        ('enterprise_execution_clearance','execution_owner'),
        ('enterprise_owner_activation','owner_activation_definer'),
        ('employee_activation','employee_activation_owner')
      ) required(rel,policy)
      WHERE NOT EXISTS (
        SELECT FROM pg_catalog.pg_policies p
        WHERE p.schemaname='public' AND p.tablename=required.rel AND p.policyname=required.policy
          AND current_user=ANY(p.roles) AND p.cmd IN ('ALL','SELECT')
          AND p.permissive='PERMISSIVE' AND p.qual='true'
      )
    ) OR EXISTS (
      SELECT FROM (VALUES
        ('membership','SELECT'), ('membership','TRIGGER'), ('membership','REFERENCES'),
        ('users','SELECT'), ('users','TRIGGER'), ('workspace','SELECT'), ('workspace','TRIGGER'),
        ('enterprise','SELECT'), ('enterprise','REFERENCES'), ('enterprise','TRIGGER'),
        ('enterprise_owner_activation','TRIGGER'), ('workspace_employee_policy','TRIGGER'),
        ('admin_application_review','TRIGGER'), ('admin_application_review','SELECT'),
        ('enterprise_execution_clearance','SELECT'), ('employee_activation','SELECT'),
        ('employee_activation','TRIGGER'), ('employee_operation','SELECT'),
        ('session','SELECT'), ('audit_log','INSERT'),
        ('employee_project_access','SELECT'), ('employee_project_collaboration','SELECT'),
        ('employee_customer_access','SELECT'), ('employee_task_access','SELECT')
      ) required(rel,priv) WHERE NOT has_table_privilege('public.' || required.rel,required.priv)
    ) OR EXISTS (
      SELECT FROM (VALUES
        ('membership','role'), ('membership','position'), ('membership','personal_authority_after'),
        ('session','revoked_at'), ('employee_project_access','revoked_at'),
        ('employee_project_collaboration','revoked_at'), ('employee_customer_access','revoked_at'),
        ('employee_task_access','revoked_at')
      ) required(rel,col) WHERE NOT has_column_privilege('public.' || required.rel,required.col,'UPDATE')
    ) OR EXISTS (
      SELECT FROM unnest(ARRAY['users','workspace','employee_activation']) rel
      WHERE NOT has_any_column_privilege('public.' || rel,'UPDATE')
    ) OR EXISTS (
      SELECT FROM unnest(ARRAY['public.current_workspace_id()','public.app_employee_authority()',
        'public.app_employee_undisputed()','public.app_can_login_workspace(uuid,uuid)',
        'public.app_employee_handover(uuid)']) fn WHERE NOT has_function_privilege(fn,'EXECUTE')
    ) THEN RAISE EXCEPTION 'EMPLOYEE_ORGANIZATION_REQUIRES_HELPER_OWNER';
  END IF;
END $$;

CREATE TABLE public.employee_department (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disabled_at timestamptz,
  PRIMARY KEY (workspace_id,id),
  CONSTRAINT department_enterprise FOREIGN KEY (workspace_id)
    REFERENCES public.enterprise(workspace_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT department_lifetime CHECK (name=btrim(name) AND char_length(name) BETWEEN 1 AND 80
    AND name !~ '[[:cntrl:]]' AND isfinite(created_at)
    AND (disabled_at IS NULL OR (isfinite(disabled_at) AND disabled_at>=created_at)))
);
CREATE UNIQUE INDEX employee_department_active_name
  ON public.employee_department(workspace_id,lower(name)) WHERE disabled_at IS NULL;

-- Preserve immutable before/after evidence, including moves that only change
-- the primary department. A decision cannot be re-used to activate old rights.
CREATE TABLE public.employee_organization_decision (
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL,
  action text NOT NULL,
  actor_id uuid NOT NULL,
  fingerprint text NOT NULL,
  membership_id uuid,
  manager_id uuid,
  department_id uuid,
  previous_department_id uuid,
  previous_position text,
  position text,
  subject_binding text,
  handover_ref uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,request_id),
  CONSTRAINT organization_actor FOREIGN KEY (workspace_id,actor_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT organization_target FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT organization_manager FOREIGN KEY (workspace_id,manager_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT organization_department FOREIGN KEY (workspace_id,department_id)
    REFERENCES public.employee_department(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT organization_previous_department FOREIGN KEY (workspace_id,previous_department_id)
    REFERENCES public.employee_department(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT organization_decision_shape CHECK (
    fingerprint ~ '^[0-9a-f]{64}$' AND isfinite(created_at)
    AND actor_id IS DISTINCT FROM membership_id AND actor_id IS DISTINCT FROM manager_id
    AND (action='transfer' OR (previous_department_id IS NULL AND previous_position IS NULL
      AND position IS NULL AND subject_binding IS NULL AND handover_ref IS NULL))
    AND ((action IN ('createDepartment','disableDepartment') AND department_id IS NOT NULL
          AND membership_id IS NULL AND manager_id IS NULL)
      OR (action='transfer' AND membership_id IS NOT NULL AND manager_id IS NULL
          AND previous_position IS NOT NULL AND previous_position IN ('admin','sales','supervisor')
          AND position IS NOT NULL AND position IN ('admin','sales','supervisor')
          AND (previous_position,previous_department_id) IS DISTINCT FROM (position,department_id)
          AND subject_binding IS NOT NULL AND subject_binding ~ '^[0-9a-f]{64}$')
      OR (action IN ('grantScope','revokeScope') AND department_id IS NULL
          AND membership_id IS NOT NULL AND manager_id IS NOT NULL AND manager_id<>membership_id)))
);
CREATE INDEX employee_organization_history
  ON public.employee_organization_decision(workspace_id,membership_id,created_at);

-- One optional current projection per appointment. A NULL department is an
-- explicit move out of a department. It does not imply enterprise scope.
CREATE TABLE public.employee_organization_member (
  workspace_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  department_id uuid,
  request_id uuid NOT NULL,
  subject_binding text NOT NULL,
  handover_ref uuid,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,membership_id),
  CONSTRAINT organization_member_appointment FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT organization_member_department FOREIGN KEY (workspace_id,department_id)
    REFERENCES public.employee_department(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT organization_member_decision FOREIGN KEY (workspace_id,request_id)
    REFERENCES public.employee_organization_decision(workspace_id,request_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT organization_member_subject CHECK (subject_binding ~ '^[0-9a-f]{64}$' AND isfinite(changed_at))
);
CREATE INDEX employee_organization_department ON public.employee_organization_member(workspace_id,department_id);

CREATE TABLE public.employee_management_scope (
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  manager_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  revocation_id uuid,
  PRIMARY KEY (workspace_id,request_id),
  CONSTRAINT management_owner FOREIGN KEY (workspace_id,owner_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT management_manager FOREIGN KEY (workspace_id,manager_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT management_target FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT management_grant FOREIGN KEY (workspace_id,request_id)
    REFERENCES public.employee_organization_decision(workspace_id,request_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT management_revocation FOREIGN KEY (workspace_id,revocation_id)
    REFERENCES public.employee_organization_decision(workspace_id,request_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT management_lifetime CHECK (owner_id<>manager_id AND owner_id<>membership_id AND manager_id<>membership_id
    AND isfinite(granted_at) AND ((revoked_at IS NULL AND revocation_id IS NULL)
      OR (revoked_at IS NOT NULL AND isfinite(revoked_at) AND revoked_at>=granted_at)))
);
CREATE UNIQUE INDEX employee_management_scope_active
  ON public.employee_management_scope(workspace_id,manager_id,membership_id) WHERE revoked_at IS NULL;
CREATE INDEX employee_management_scope_target ON public.employee_management_scope(workspace_id,membership_id);
CREATE INDEX employee_management_scope_manager ON public.employee_management_scope(workspace_id,manager_id);

ALTER TABLE public.employee_department ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_department FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_organization_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_organization_decision FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_organization_member ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_organization_member FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_management_scope ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_management_scope FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.employee_department,public.employee_organization_decision,
  public.employee_organization_member,public.employee_management_scope FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE POLICY department_owner ON public.employee_department TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY department_read ON public.employee_department FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
CREATE POLICY organization_decision_owner ON public.employee_organization_decision TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY organization_decision_read ON public.employee_organization_decision FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
CREATE POLICY organization_member_owner ON public.employee_organization_member TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY organization_member_read ON public.employee_organization_member FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
CREATE POLICY management_scope_owner ON public.employee_management_scope TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY management_scope_read ON public.employee_management_scope FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
GRANT SELECT(workspace_id,id,name,disabled_at) ON public.employee_department TO gain_saas_app;
-- Only the request namespace is needed by the original lifecycle writer.
-- The version helper checks all hidden activation and decision fields.
GRANT SELECT(workspace_id,request_id) ON public.employee_organization_decision TO gain_saas_app;
GRANT SELECT(workspace_id,membership_id,department_id,request_id,subject_binding,handover_ref)
  ON public.employee_organization_member TO gain_saas_app;
GRANT SELECT(workspace_id,request_id,owner_id,manager_id,membership_id,granted_at,revoked_at)
  ON public.employee_management_scope TO gain_saas_app;

-- Match statusOptions.binding exactly. Quoting each JSON element separately
-- preserves spaces inside names, quotes, Unicode and the literal JSON null.
CREATE FUNCTION public.organization_subject_binding(
  ws uuid, member_id uuid, uid uuid, address text, member_role text, job text, employee text, handover uuid
) RETURNS text LANGUAGE sql IMMUTABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT encode(sha256(convert_to(
    '['||concat_ws(',',to_json(ws),to_json(member_id),to_json(uid),to_json(address),
      to_json(member_role),to_json(job),to_json(employee),coalesce(to_json(handover)::text,'null'))||']',
    'UTF8')),'hex')
$$;
REVOKE ALL ON FUNCTION public.organization_subject_binding(uuid,uuid,uuid,text,text,text,text,uuid)
  FROM PUBLIC,gain_saas_app,gain_saas_admin;

CREATE FUNCTION public.app_employee_department_version(target uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(d.workspace_id,d.id,d.xmin,d.name)::text,'UTF8')),'hex')
  FROM public.employee_department d
  WHERE d.workspace_id=public.current_workspace_id() AND d.id=target AND d.disabled_at IS NULL
$$;

-- A version is an optimistic form check, never authority. Do not issue one
-- for a historical role without its activation or post-handover appointment.
-- Once a transfer exists it supersedes the initial position for this tenure.
CREATE FUNCTION public.app_employee_organization_version(target uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT encode(sha256(convert_to(jsonb_build_array(
    m.workspace_id,m.id,m.user_id,m.xmin,u.xmin,m.role,m.position,m.status,m.pause_request_id,
    e.owner_membership_id,e.xmin,w.xmin,h.reference,opening.request_id,assigned.request_id,
    om.request_id,om.department_id,om.xmin,activation.xmin,scopes.revision
  )::text,'UTF8')),'hex')
  FROM public.membership m
  JOIN public.users u ON u.id=m.user_id
  JOIN public.workspace w ON w.id=m.workspace_id
  JOIN public.enterprise e ON e.workspace_id=m.workspace_id
  CROSS JOIN LATERAL public.app_employee_handover(m.id) h
  CROSS JOIN LATERAL (
    SELECT public.organization_subject_binding(m.workspace_id,m.id,m.user_id,u.email,
      m.role,m.position,m.employee_name,h.reference) AS binding
  ) subject
  LEFT JOIN public.employee_activation activation ON activation.workspace_id=m.workspace_id
    AND activation.membership_id=m.id AND activation.user_id=m.user_id
    AND activation.activated_at IS NOT NULL AND activation.revoked_at IS NULL
  LEFT JOIN public.employee_operation opening ON opening.workspace_id=m.workspace_id
    AND opening.membership_id=m.id AND opening.action='create' AND opening.request_id=activation.request_id
  LEFT JOIN public.membership issuer ON issuer.workspace_id=m.workspace_id AND issuer.id=opening.actor_id
  LEFT JOIN public.employee_operation assigned ON assigned.workspace_id=m.workspace_id
    AND assigned.membership_id=m.id AND assigned.action='assign' AND assigned.handover_ref=h.reference
  LEFT JOIN public.employee_organization_member om ON om.workspace_id=m.workspace_id
    AND om.membership_id=m.id AND om.handover_ref IS NOT DISTINCT FROM h.reference
  LEFT JOIN public.employee_organization_decision od ON od.workspace_id=m.workspace_id
    AND od.request_id=om.request_id AND od.action='transfer' AND od.membership_id=m.id
    AND od.handover_ref IS NOT DISTINCT FROM h.reference AND od.position=m.position
    AND od.department_id IS NOT DISTINCT FROM om.department_id AND od.subject_binding=om.subject_binding
  CROSS JOIN LATERAL (
    SELECT jsonb_build_array(count(*),count(g.revoked_at),
      array_agg(g.request_id ORDER BY g.request_id) FILTER (WHERE g.revoked_at IS NULL)) AS revision
    FROM public.employee_management_scope g WHERE g.workspace_id=m.workspace_id
      AND (g.manager_id=m.id OR g.membership_id=m.id)
  ) scopes
  WHERE m.workspace_id=public.current_workspace_id() AND m.id=target
    AND h.sole AND u.status='active' AND btrim(u.password_hash)<>''
    AND ((e.owner_membership_id=m.id AND m.role='admin' AND m.status='active')
      OR (m.id<>e.owner_membership_id AND m.status IN ('active','paused') AND m.employee_name IS NOT NULL
        AND ((m.role='member' AND m.position IN ('sales','supervisor')) OR (m.role='admin' AND m.position='admin'))
        AND CASE WHEN h.reference IS NOT NULL THEN assigned.request_id IS NOT NULL
                 ELSE opening.request_id IS NOT NULL AND issuer.id IS NOT NULL END
        AND CASE WHEN om.request_id IS NOT NULL THEN od.request_id IS NOT NULL AND om.subject_binding=subject.binding
                 WHEN h.reference IS NOT NULL THEN assigned.subject_binding=subject.binding
                 ELSE opening.fingerprint=encode(sha256(convert_to(
                   '['||concat_ws(',',to_json(m.workspace_id),to_json(issuer.user_id),'"create"',
                     to_json(opening.request_id),to_json(m.employee_name),to_json(u.email),to_json(m.position))||']',
                   'UTF8')),'hex') END))
$$;
REVOKE ALL ON FUNCTION public.app_employee_department_version(uuid),public.app_employee_organization_version(uuid)
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
GRANT EXECUTE ON FUNCTION public.app_employee_department_version(uuid),public.app_employee_organization_version(uuid)
  TO gain_saas_app;

-- An owner handover retires the old department projection. Never revive
-- that projection when the former owner is formally assigned a new role.
-- Unknown non-terminal states remain occupied until they are reconciled.
CREATE FUNCTION public.organization_department_occupied(dept uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.employee_organization_member om
    JOIN public.membership m ON m.workspace_id=om.workspace_id AND m.id=om.membership_id
    JOIN public.enterprise e ON e.workspace_id=m.workspace_id
    LEFT JOIN LATERAL public.app_employee_handover(m.id) h ON true
    WHERE om.workspace_id=public.current_workspace_id() AND om.department_id=dept
      AND m.id IS DISTINCT FROM e.owner_membership_id
      AND m.status NOT IN ('left','removed','departed','cancelled')
      AND (m.status NOT IN ('active','paused') OR om.handover_ref IS NOT DISTINCT FROM h.reference)
  )
$$;
REVOKE ALL ON FUNCTION public.organization_department_occupied(uuid) FROM PUBLIC,gain_saas_app,gain_saas_admin;

-- Only the append-only decision and a matching, locked appointment can
-- establish a new projection. A retired scope cannot be opened again.
CREATE FUNCTION public.guard_employee_organization() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_OP='DELETE' OR public.current_workspace_id() IS DISTINCT FROM NEW.workspace_id THEN
    RAISE EXCEPTION 'EMPLOYEE_ORGANIZATION_HISTORY_IMMUTABLE';
  END IF;
  IF TG_TABLE_NAME='employee_organization_decision' THEN
    IF TG_OP='UPDATE' THEN RAISE EXCEPTION 'EMPLOYEE_ORGANIZATION_HISTORY_IMMUTABLE'; END IF;
    NEW.created_at := clock_timestamp();
  ELSIF TG_TABLE_NAME='employee_department' THEN
    IF TG_OP='INSERT' THEN
      IF NEW.disabled_at IS NOT NULL THEN RAISE EXCEPTION 'EMPLOYEE_DEPARTMENT_INVALID'; END IF;
      NEW.created_at := clock_timestamp();
    ELSE
      IF OLD.disabled_at IS NOT NULL OR NEW.disabled_at IS NULL
          OR (to_jsonb(NEW)-'disabled_at') IS DISTINCT FROM (to_jsonb(OLD)-'disabled_at')
          OR public.organization_department_occupied(OLD.id)
        THEN RAISE EXCEPTION 'EMPLOYEE_DEPARTMENT_INVALID'; END IF;
      NEW.disabled_at := clock_timestamp();
    END IF;
  ELSIF TG_TABLE_NAME='employee_organization_member' THEN
    IF (TG_OP='UPDATE' AND ((OLD.workspace_id,OLD.membership_id) IS DISTINCT FROM (NEW.workspace_id,NEW.membership_id)
          OR OLD.request_id=NEW.request_id))
        OR NOT EXISTS (
          SELECT FROM public.employee_organization_decision d
          WHERE d.workspace_id=NEW.workspace_id AND d.request_id=NEW.request_id AND d.action='transfer'
            AND d.membership_id=NEW.membership_id AND d.department_id IS NOT DISTINCT FROM NEW.department_id
            AND d.subject_binding=NEW.subject_binding AND d.handover_ref IS NOT DISTINCT FROM NEW.handover_ref
            AND (TG_OP='INSERT' OR d.created_at>OLD.changed_at)
        ) OR (NEW.department_id IS NOT NULL AND NOT EXISTS (
          SELECT FROM public.employee_department dept WHERE dept.workspace_id=NEW.workspace_id
            AND dept.id=NEW.department_id AND dept.disabled_at IS NULL FOR SHARE
        )) THEN RAISE EXCEPTION 'EMPLOYEE_ORGANIZATION_DECISION_REQUIRED'; END IF;
    NEW.changed_at := clock_timestamp();
  ELSIF TG_OP='INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NOT EXISTS (
      SELECT FROM public.employee_organization_decision d
      WHERE d.workspace_id=NEW.workspace_id AND d.request_id=NEW.request_id AND d.action='grantScope'
        AND d.actor_id=NEW.owner_id AND d.manager_id=NEW.manager_id AND d.membership_id=NEW.membership_id
    ) THEN RAISE EXCEPTION 'EMPLOYEE_ORGANIZATION_DECISION_REQUIRED'; END IF;
    NEW.granted_at := clock_timestamp();
  ELSE
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
      OR (to_jsonb(OLD)-'revoked_at'-'revocation_id') IS DISTINCT FROM (to_jsonb(NEW)-'revoked_at'-'revocation_id')
      OR (NEW.revocation_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM public.employee_organization_decision d WHERE d.workspace_id=OLD.workspace_id
          AND d.request_id=NEW.revocation_id AND d.action='revokeScope' AND d.actor_id=OLD.owner_id
          AND d.manager_id=OLD.manager_id AND d.membership_id=OLD.membership_id
      )) THEN RAISE EXCEPTION 'EMPLOYEE_ORGANIZATION_HISTORY_IMMUTABLE'; END IF;
    NEW.revoked_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_employee_organization() FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER protect_organization_decision BEFORE INSERT OR UPDATE OR DELETE ON public.employee_organization_decision
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_organization();
CREATE TRIGGER protect_department BEFORE INSERT OR UPDATE OR DELETE ON public.employee_department
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_organization();
CREATE TRIGGER protect_organization_member BEFORE INSERT OR UPDATE OR DELETE ON public.employee_organization_member
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_organization();
CREATE TRIGGER protect_management_scope BEFORE INSERT OR UPDATE OR DELETE ON public.employee_management_scope
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_organization();

-- Runs after employment_authority_change (alphabetical trigger order). A
-- same-position transfer has no role transition. Its new projection alone
-- may advance the watermark. Caller-supplied timestamps are never trusted.
CREATE FUNCTION public.mark_employee_department_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE moved_at timestamptz;
BEGIN
  SELECT om.changed_at INTO moved_at FROM public.employee_organization_member om
    WHERE om.workspace_id=NEW.workspace_id AND om.membership_id=NEW.id
      AND om.workspace_id=public.current_workspace_id();
  IF moved_at IS NOT NULL AND (NEW.personal_authority_after IS NULL OR moved_at>NEW.personal_authority_after)
    THEN NEW.personal_authority_after := moved_at; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.mark_employee_department_change() FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER organization_authority_change BEFORE UPDATE OF personal_authority_after ON public.membership
  FOR EACH ROW EXECUTE FUNCTION public.mark_employee_department_change();

-- A manager may resume the same paused employee. A manager's own pause,
-- change of owner, conflict or change of job ends the grant permanently.
-- Cross-workspace events derive each context from authoritative rows and
-- restore the caller's transaction-local setting before returning.
CREATE FUNCTION public.retire_employee_management_scope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  prior_scope text := current_setting('app.current_workspace_id',true);
  affected record;
  ws uuid;
  target_change boolean;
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
      UPDATE public.employee_management_scope SET revoked_at=clock_timestamp()
        WHERE workspace_id=ws AND revoked_at IS NULL;
    END LOOP;
  ELSIF TG_TABLE_NAME='users' THEN
    IF (OLD.status,OLD.email,OLD.password_hash,OLD.personal_authority_after)
        IS NOT DISTINCT FROM (NEW.status,NEW.email,NEW.password_hash,NEW.personal_authority_after)
      THEN RETURN NULL; END IF;
    FOR affected IN SELECT id,workspace_id FROM public.membership WHERE user_id=OLD.id LOOP
      PERFORM set_config('app.current_workspace_id',affected.workspace_id::text,true);
      UPDATE public.employee_management_scope SET revoked_at=clock_timestamp()
        WHERE workspace_id=affected.workspace_id AND affected.id IN (manager_id,membership_id,owner_id)
          AND revoked_at IS NULL;
    END LOOP;
  ELSIF TG_TABLE_NAME='membership' THEN
    IF TG_OP='UPDATE' THEN
      PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
      IF (OLD.user_id IS DISTINCT FROM NEW.user_id OR
          (OLD.status IN ('left','removed','departed','cancelled')
            AND NEW.status NOT IN ('left','removed','departed','cancelled')))
        AND (EXISTS (SELECT FROM public.employee_organization_member
                 WHERE workspace_id=OLD.workspace_id AND membership_id=OLD.id)
             OR EXISTS (SELECT FROM public.employee_management_scope
                 WHERE workspace_id=OLD.workspace_id AND OLD.id IN (manager_id,membership_id,owner_id)))
        THEN RAISE EXCEPTION 'EMPLOYEE_ORGANIZATION_APPOINTMENT_IMMUTABLE'; END IF;
      target_change := (OLD.user_id,OLD.role,OLD.position,OLD.workspace_id,OLD.employee_name)
        IS DISTINCT FROM (NEW.user_id,NEW.role,NEW.position,NEW.workspace_id,NEW.employee_name)
        OR NEW.status NOT IN ('active','paused')
        OR (OLD.status=NEW.status AND OLD.personal_authority_after IS DISTINCT FROM NEW.personal_authority_after);
      IF target_change OR OLD.status IS DISTINCT FROM NEW.status THEN
        UPDATE public.employee_management_scope SET revoked_at=clock_timestamp()
          WHERE workspace_id=OLD.workspace_id AND revoked_at IS NULL
            AND (manager_id=OLD.id OR owner_id=OLD.id OR (target_change AND membership_id=OLD.id));
      END IF;
    END IF;
    IF NEW.status NOT IN ('left','removed','departed','cancelled') THEN
      PERFORM pg_advisory_xact_lock(hashtext('employee-organization-user'),hashtext(NEW.user_id::text));
      FOR affected IN SELECT id,workspace_id FROM public.membership WHERE user_id=NEW.user_id AND id<>NEW.id LOOP
        PERFORM set_config('app.current_workspace_id',affected.workspace_id::text,true);
        UPDATE public.employee_management_scope SET revoked_at=clock_timestamp()
          WHERE workspace_id=affected.workspace_id AND affected.id IN (manager_id,membership_id,owner_id)
            AND revoked_at IS NULL;
      END LOOP;
    END IF;
  ELSIF TG_TABLE_NAME='employee_activation' THEN
    IF TG_OP='DELETE' OR (OLD.user_id,OLD.membership_id,OLD.workspace_id,OLD.activated_at,OLD.revoked_at)
        IS DISTINCT FROM (NEW.user_id,NEW.membership_id,NEW.workspace_id,NEW.activated_at,NEW.revoked_at) THEN
      PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
      UPDATE public.employee_management_scope SET revoked_at=clock_timestamp()
        WHERE workspace_id=OLD.workspace_id AND OLD.membership_id IN (manager_id,membership_id,owner_id)
          AND revoked_at IS NULL;
    END IF;
  ELSE
    IF TG_TABLE_NAME='workspace' THEN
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
    UPDATE public.employee_management_scope SET revoked_at=clock_timestamp()
      WHERE workspace_id=ws AND revoked_at IS NULL;
  END IF;
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION public.retire_employee_management_scope() FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER retire_management_dispute AFTER INSERT OR UPDATE ON public.admin_application_review
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_management_scope();
CREATE TRIGGER retire_management_appointment AFTER INSERT OR UPDATE ON public.membership
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_management_scope();
CREATE TRIGGER retire_management_account AFTER UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_management_scope();
CREATE TRIGGER retire_management_workspace AFTER UPDATE ON public.workspace
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_management_scope();
CREATE TRIGGER retire_management_enterprise AFTER UPDATE ON public.enterprise
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_management_scope();
CREATE TRIGGER retire_management_owner_activation AFTER UPDATE OR DELETE ON public.enterprise_owner_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_management_scope();
CREATE TRIGGER retire_management_employee_activation AFTER UPDATE OR DELETE ON public.employee_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_management_scope();
CREATE TRIGGER retire_management_policy AFTER UPDATE OR DELETE ON public.workspace_employee_policy
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_management_scope();

-- The sole application writer. The session identifies a user, while the
-- company, appointment, decision clock and fingerprints come from the DB.
-- No credential or unscoped role is accepted as a substitute for a grant.
CREATE FUNCTION public.app_employee_organization(
  p_actor uuid, p_jti text, p_request uuid, p_action text, p_target uuid,
  p_manager uuid, p_department uuid, p_name text, p_position text,
  p_reason text, p_version text, p_manager_version text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  principal uuid;
  owner_member uuid;
  actor_member uuid;
  actor_position text;
  capacity integer;
  expires timestamptz;
  old_receipt public.employee_organization_decision%ROWTYPE;
  employee public.membership%ROWTYPE;
  target_email text;
  grant_request uuid;
  prior_department uuid;
  chosen_department uuid := p_department;
  prior_handover uuid;
  resulting_role text;
  new_binding text;
  request_hash text;
  sessions jsonb := '[]'::jsonb;
  invalid constant jsonb := '{"code":"VALIDATION_ERROR"}';
  denied constant jsonb := '{"code":"EMPLOYEE_MANAGEMENT_DENIED"}';
  pending constant jsonb := '{"code":"COMPANY_ACCESS_PENDING"}';
  changed constant jsonb := '{"code":"EMPLOYEE_CHANGED"}';
  conflict constant jsonb := '{"code":"REQUEST_CONFLICT"}';
BEGIN
  IF session_user<>'gain_saas_app' OR current_setting('transaction_isolation')<>'read committed'
     OR ws IS NULL OR p_actor IS NULL OR p_jti IS NULL OR p_jti='' THEN RETURN pending; END IF;
  IF p_request IS NULL OR p_reason IS NULL OR p_reason<>btrim(p_reason)
      OR char_length(p_reason) NOT BETWEEN 1 AND 200 OR p_reason ~ '[[:cntrl:]]'
      OR (p_action='createDepartment' AND p_target IS NULL AND p_manager IS NULL AND p_department IS NULL
          AND p_name IS NOT NULL AND p_name=btrim(p_name) AND char_length(p_name) BETWEEN 1 AND 80
          AND p_name !~ '[[:cntrl:]]' AND p_position IS NULL AND p_version IS NULL AND p_manager_version IS NULL
        OR p_action='disableDepartment' AND p_target IS NULL AND p_manager IS NULL AND p_department IS NOT NULL
          AND p_name IS NULL AND p_position IS NULL AND p_version ~ '^[0-9a-f]{64}$' AND p_manager_version IS NULL
        OR p_action='transfer' AND p_target IS NOT NULL AND p_manager IS NULL AND p_name IS NULL
          AND p_position IN ('admin','sales','supervisor') AND p_version ~ '^[0-9a-f]{64}$' AND p_manager_version IS NULL
        OR p_action IN ('grantScope','revokeScope') AND p_manager IS NOT NULL AND p_target IS NOT NULL
          AND p_department IS NULL AND p_name IS NULL AND p_position IS NULL AND p_version ~ '^[0-9a-f]{64}$'
          AND p_manager_version ~ '^[0-9a-f]{64}$') IS NOT TRUE
    THEN RETURN invalid; END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(ws::text));
  SELECT a.owner_id,a.seat_limit INTO owner_member,capacity FROM public.app_employee_authority() a;
  IF owner_member IS NULL OR capacity IS NULL OR NOT public.app_employee_undisputed()
    OR capacity<(SELECT count(*) FROM public.membership m WHERE m.workspace_id=ws
                 AND m.status NOT IN ('left','removed','departed','cancelled'))
    THEN RETURN pending; END IF;

  SELECT m.id,m.position INTO actor_member,actor_position
    FROM public.membership m JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.workspace_id=ws AND m.user_id=p_actor AND m.status='active' AND m.role='admin'
      AND u.status='active' AND btrim(u.password_hash)<>'' AND w.status='ACTIVE'
      AND w.onboarding_completed_at IS NOT NULL AND w.onboarding_company_id IS NOT NULL
    FOR SHARE OF m,u,w;
  IF actor_member IS NULL OR (actor_member<>owner_member AND actor_position IS DISTINCT FROM 'admin')
    THEN RETURN pending; END IF;
  PERFORM FROM public.membership m JOIN public.users u ON u.id=m.user_id
    WHERE m.workspace_id=ws AND m.id=owner_member AND m.status='active' AND m.role='admin'
      AND u.status='active' AND btrim(u.password_hash)<>'' FOR SHARE OF m,u;
  IF NOT FOUND THEN RETURN pending; END IF;

  -- A conflicting employment also serializes on the user, including an
  -- uncommitted insertion in a different workspace. Lock in stable order.
  FOR principal IN SELECT m.user_id FROM public.membership m WHERE m.workspace_id=ws
      AND m.id IN (owner_member,actor_member,p_target,p_manager) ORDER BY m.user_id
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('employee-organization-user'),hashtext(principal::text));
  END LOOP;
  PERFORM FROM public.employee_activation a WHERE a.workspace_id=ws
    AND a.membership_id IN (owner_member,actor_member,p_target,p_manager)
    ORDER BY a.membership_id FOR SHARE;
  IF public.app_employee_organization_version(actor_member) IS NULL
    OR public.app_employee_organization_version(owner_member) IS NULL
    OR public.app_can_login_workspace(p_actor,ws) IS NOT TRUE THEN RETURN pending; END IF;

  SELECT s.expires_at AT TIME ZONE 'UTC' INTO expires
    FROM public.session s
    JOIN public.membership m ON m.workspace_id=ws AND m.id=actor_member
    JOIN public.users u ON u.id=m.user_id JOIN public.workspace w ON w.id=m.workspace_id
    WHERE s.workspace_id=ws AND s.jti=p_jti AND s.realm='tenant' AND s.subject_type='user'
      AND s.subject_id=p_actor::text AND s.revoked_at IS NULL AND isfinite(s.expires_at)
      AND s.expires_at AT TIME ZONE 'UTC'>clock_timestamp()
      AND (m.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>m.personal_authority_after)
      AND (u.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>u.personal_authority_after)
      AND (w.personal_authority_after IS NULL OR s.created_at AT TIME ZONE 'UTC'>w.personal_authority_after)
    FOR SHARE OF s;
  IF NOT FOUND OR expires<=clock_timestamp() THEN RETURN pending; END IF;

  -- Never include the refreshable login ID in a request fingerprint.
  request_hash := encode(sha256(convert_to(jsonb_build_array(ws,p_actor,p_request,p_action,
    p_target,p_manager,p_department,p_name,p_position,p_reason,p_version,p_manager_version)::text,'UTF8')),'hex');
  SELECT * INTO old_receipt FROM public.employee_organization_decision d
    WHERE d.workspace_id=ws AND d.request_id=p_request;
  IF (old_receipt.request_id IS NOT NULL AND
        (old_receipt.actor_id<>actor_member OR old_receipt.fingerprint<>request_hash))
     OR EXISTS (SELECT FROM public.employee_operation o WHERE o.workspace_id=ws AND o.request_id=p_request)
    THEN RETURN conflict; END IF;

  IF p_target IN (actor_member,owner_member) OR p_manager IN (owner_member,p_target) THEN RETURN denied; END IF;
  IF actor_member<>owner_member THEN
    IF p_action<>'transfer' OR p_position='admin' THEN RETURN denied; END IF;
    PERFORM FROM public.employee_management_scope g
      JOIN public.membership m ON m.workspace_id=g.workspace_id AND m.id=g.membership_id
      WHERE g.workspace_id=ws AND g.manager_id=actor_member AND g.owner_id=owner_member
        AND g.membership_id=p_target AND g.revoked_at IS NULL AND m.role='member'
        AND m.status='active' AND m.position IN ('sales','supervisor') FOR SHARE OF g,m;
    IF NOT FOUND THEN RETURN denied; END IF;
  END IF;
  IF old_receipt.request_id IS NOT NULL THEN
    -- A replay acknowledges only the earlier decision. Never accept a
    -- departed target or reuse an old administrator's lost appointment.
    IF p_target IS NOT NULL THEN
      PERFORM FROM public.membership m JOIN public.users u ON u.id=m.user_id
        WHERE m.workspace_id=ws AND m.id=p_target AND m.status IN ('active','paused')
          AND (p_manager IS NULL OR (m.role='member' AND m.position IN ('sales','supervisor')))
        FOR SHARE OF m,u;
      IF NOT FOUND OR public.app_employee_organization_version(p_target) IS NULL THEN RETURN changed; END IF;
    END IF;
    IF p_manager IS NOT NULL THEN
      PERFORM FROM public.membership m JOIN public.users u ON u.id=m.user_id
        WHERE m.workspace_id=ws AND m.id=p_manager AND m.status='active' AND m.role='admin'
          AND m.position='admin' AND public.app_can_login_workspace(m.user_id,ws)
        FOR SHARE OF m,u;
      IF NOT FOUND OR public.app_employee_organization_version(p_manager) IS NULL THEN RETURN changed; END IF;
    END IF;
    IF expires<=clock_timestamp() THEN RETURN pending; END IF;
    RETURN jsonb_build_object('id',coalesce(old_receipt.membership_id,old_receipt.department_id),'replayed',true);
  END IF;

  IF p_department IS NOT NULL THEN
    PERFORM FROM public.employee_department d
      WHERE d.workspace_id=ws AND d.id=p_department AND d.disabled_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN changed; END IF;
  END IF;
  IF p_action='createDepartment' THEN
    IF EXISTS (SELECT FROM public.employee_department d WHERE d.workspace_id=ws
                 AND lower(d.name)=lower(p_name) AND d.disabled_at IS NULL)
      THEN RETURN '{"code":"DEPARTMENT_EXISTS"}'::jsonb; END IF;
  ELSIF p_action='disableDepartment' THEN
    IF p_version IS DISTINCT FROM public.app_employee_department_version(p_department) THEN RETURN changed; END IF;
    IF public.organization_department_occupied(p_department)
      THEN RETURN '{"code":"DEPARTMENT_NOT_EMPTY"}'::jsonb; END IF;
  ELSE
    SELECT m.* INTO employee FROM public.membership m JOIN public.users u ON u.id=m.user_id
      WHERE m.workspace_id=ws AND m.id=p_target AND u.status='active' AND btrim(u.password_hash)<>''
        AND (m.status='active' OR (p_action='revokeScope' AND m.status='paused'))
      FOR UPDATE OF m FOR SHARE OF u;
    IF NOT FOUND OR p_version IS DISTINCT FROM public.app_employee_organization_version(p_target)
      OR (employee.status='active' AND public.app_can_login_workspace(employee.user_id,ws) IS NOT TRUE)
      THEN RETURN changed; END IF;
    IF p_action='transfer' THEN
      SELECT h.reference INTO prior_handover FROM public.app_employee_handover(p_target) h;
      SELECT om.department_id INTO prior_department FROM public.employee_organization_member om
        WHERE om.workspace_id=ws AND om.membership_id=p_target
          AND om.handover_ref IS NOT DISTINCT FROM prior_handover FOR UPDATE;
      IF employee.position=p_position AND prior_department IS NOT DISTINCT FROM p_department THEN RETURN changed; END IF;
      IF employee.role='admin' AND p_position<>'admin' THEN
        PERFORM FROM public.membership m JOIN public.users u ON u.id=m.user_id
          WHERE m.workspace_id=ws AND m.id<>p_target AND m.status='active' AND m.role='admin'
            AND u.status='active' AND btrim(u.password_hash)<>'' AND public.app_can_login_workspace(m.user_id,ws)
            AND public.app_employee_organization_version(m.id) IS NOT NULL LIMIT 1 FOR SHARE OF m,u;
        IF NOT FOUND THEN RETURN '{"code":"LAST_ADMIN"}'::jsonb; END IF;
      END IF;
      SELECT u.email INTO target_email FROM public.users u WHERE u.id=employee.user_id;
      resulting_role := CASE WHEN p_position='admin' THEN 'admin' ELSE 'member' END;
      new_binding := public.organization_subject_binding(ws,p_target,employee.user_id,target_email,
        resulting_role,p_position,employee.employee_name,prior_handover);
    ELSE
      IF employee.role<>'member' OR employee.position NOT IN ('sales','supervisor') THEN RETURN denied; END IF;
      PERFORM FROM public.membership m JOIN public.users u ON u.id=m.user_id
        WHERE m.workspace_id=ws AND m.id=p_manager AND m.status='active' AND m.role='admin' AND m.position='admin'
          AND u.status='active' AND btrim(u.password_hash)<>'' AND public.app_can_login_workspace(m.user_id,ws)
        FOR SHARE OF m,u;
      IF NOT FOUND OR p_manager_version IS DISTINCT FROM public.app_employee_organization_version(p_manager)
        THEN RETURN changed; END IF;
      SELECT g.request_id INTO grant_request FROM public.employee_management_scope g
        WHERE g.workspace_id=ws AND g.owner_id=owner_member AND g.manager_id=p_manager
          AND g.membership_id=p_target AND g.revoked_at IS NULL FOR UPDATE;
      IF (p_action='grantScope')=(grant_request IS NOT NULL) THEN RETURN changed; END IF;
    END IF;
  END IF;

  IF expires<=clock_timestamp() THEN RETURN pending; END IF;
  IF p_action='createDepartment' THEN
    INSERT INTO public.employee_department(workspace_id,name) VALUES(ws,p_name) RETURNING id INTO chosen_department;
  ELSIF p_action='disableDepartment' THEN
    UPDATE public.employee_department SET disabled_at=clock_timestamp() WHERE workspace_id=ws AND id=p_department;
  END IF;
  INSERT INTO public.employee_organization_decision(workspace_id,request_id,action,actor_id,fingerprint,
      membership_id,manager_id,department_id,previous_department_id,previous_position,position,subject_binding,handover_ref)
    VALUES(ws,p_request,p_action,actor_member,request_hash,p_target,p_manager,chosen_department,prior_department,
      CASE WHEN p_action='transfer' THEN employee.position END,p_position,new_binding,prior_handover);

  IF p_action='grantScope' THEN
    INSERT INTO public.employee_management_scope(workspace_id,request_id,owner_id,manager_id,membership_id)
      VALUES(ws,p_request,owner_member,p_manager,p_target);
  ELSIF p_action='revokeScope' THEN
    UPDATE public.employee_management_scope SET revoked_at=clock_timestamp(),revocation_id=p_request
      WHERE workspace_id=ws AND request_id=grant_request AND revoked_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_SCOPE_CHANGED'; END IF;
  ELSIF p_action='transfer' THEN
    INSERT INTO public.employee_organization_member(workspace_id,membership_id,department_id,request_id,subject_binding,handover_ref)
      VALUES(ws,p_target,p_department,p_request,new_binding,prior_handover)
      ON CONFLICT (workspace_id,membership_id) DO UPDATE SET
        department_id=excluded.department_id,request_id=excluded.request_id,
        subject_binding=excluded.subject_binding,handover_ref=excluded.handover_ref;
    UPDATE public.membership SET role=resulting_role,position=p_position,
        personal_authority_after=personal_authority_after
      WHERE workspace_id=ws AND id=p_target AND status='active';
    IF NOT FOUND OR NOT EXISTS (
      SELECT FROM public.membership m WHERE m.workspace_id=ws AND m.id=p_target
        AND m.role=resulting_role AND m.position=p_position AND m.personal_authority_after IS NOT NULL
        AND (employee.personal_authority_after IS NULL OR m.personal_authority_after>employee.personal_authority_after)
        AND public.app_can_login_workspace(m.user_id,ws)
    ) THEN RAISE EXCEPTION 'EMPLOYEE_TRANSFER_INVALID'; END IF;

    -- Role-based triggers do not see an unchanged job title. Retire all
    -- unexpired and expired open grants. Never alter the original task,
    -- project, engagement, purchasing, historical author or owner records.
    UPDATE public.employee_project_access SET revoked_at=clock_timestamp()
      WHERE workspace_id=ws AND membership_id=p_target AND revoked_at IS NULL;
    UPDATE public.employee_project_collaboration SET revoked_at=clock_timestamp()
      WHERE workspace_id=ws AND (membership_id=p_target OR owner_membership_id=p_target) AND revoked_at IS NULL;
    UPDATE public.employee_customer_access SET revoked_at=clock_timestamp()
      WHERE workspace_id=ws AND membership_id=p_target AND revoked_at IS NULL;
    UPDATE public.employee_task_access SET revoked_at=clock_timestamp()
      WHERE workspace_id=ws AND membership_id=p_target AND revoked_at IS NULL;
    UPDATE public.employee_management_scope SET revoked_at=clock_timestamp()
      WHERE workspace_id=ws AND (membership_id=p_target OR manager_id=p_target) AND revoked_at IS NULL;
    WITH closed AS (
      UPDATE public.session SET revoked_at=clock_timestamp() AT TIME ZONE 'UTC'
        WHERE realm='tenant' AND subject_type='user' AND lower(subject_id)=employee.user_id::text
          AND (workspace_id=ws OR workspace_id IS NULL) AND revoked_at IS NULL RETURNING jti
    ) SELECT coalesce(jsonb_agg(jsonb_build_object('jti',jti)),'[]'::jsonb) INTO sessions FROM closed;
  END IF;
  INSERT INTO public.audit_log(id,realm,actor_id,workspace_id,action,target,detail,at)
    VALUES(gen_random_uuid(),'tenant',p_actor::text,ws,'enterprise.organization.' || p_action,
      coalesce(p_target,chosen_department)::text,jsonb_strip_nulls(jsonb_build_object(
        'requestId',p_request,'actorMembershipId',actor_member,'membershipId',p_target,'managerId',p_manager,
        'departmentId',chosen_department,'previousDepartmentId',prior_department,'position',p_position,
        'previousPosition',CASE WHEN p_action='transfer' THEN employee.position END,
        'reason',p_reason,'revokedSessions',jsonb_array_length(sessions))),clock_timestamp() AT TIME ZONE 'UTC');
  -- A row lock or audit trigger can make a valid session expire mid-write.
  -- Roll the entire operation back before returning the denial.
  IF expires<=clock_timestamp() THEN RAISE SQLSTATE 'P0403'; END IF;
  RETURN jsonb_build_object('id',coalesce(p_target,chosen_department),'replayed',false)
    || CASE WHEN p_action='transfer' THEN jsonb_build_object('userId',employee.user_id,'sessions',sessions)
            ELSE '{}'::jsonb END;
EXCEPTION WHEN SQLSTATE 'P0403' THEN RETURN pending;
END $$;
REVOKE ALL ON FUNCTION public.app_employee_organization(uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,text,text)
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
GRANT EXECUTE ON FUNCTION public.app_employee_organization(uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,text,text)
  TO gain_saas_app;
COMMIT;
