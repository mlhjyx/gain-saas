BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Keep the B3 evidence chain, issuer, workspace and application principal
-- unchanged. This expansion grants no access to quote or document storage.
DO $$
BEGIN
  IF current_user IN ('gain_saas_app','gain_saas_admin') OR session_user IN ('gain_saas_app','gain_saas_admin')
    OR EXISTS (
      SELECT FROM unnest(ARRAY['employee_sharing_authority','employee_sharing_binding','employee_share_grant',
        'employee_project_access','employee_task_access','employee_task_responsibility','task_run']) rel
      WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_class c WHERE c.oid=to_regclass('public.' || rel)
        AND c.relrowsecurity AND c.relforcerowsecurity AND c.relowner=current_user::regrole)
    ) OR EXISTS (
      SELECT FROM unnest(ARRAY['employee_sharing_authority','employee_share_grant','employee_project_access',
        'employee_task_access','task_run']) rel WHERE NOT has_table_privilege('public.' || rel,'TRIGGER')
    ) OR EXISTS (
      SELECT FROM unnest(ARRAY['employee_sharing_actor(uuid,text)','employee_sharing_sources(uuid,uuid)',
        'employee_sharing_member(uuid)','employee_live_shares(uuid)','employee_share_revision(uuid,uuid,text)',
        'lock_employee_sharing_resource(text,uuid)','app_employee_organization_version(uuid)']) sig
      WHERE NOT has_function_privilege('public.' || sig,'EXECUTE')
    ) OR NOT has_table_privilege('public.audit_log','INSERT')
    THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_REQUIRES_HELPER_OWNER'; END IF;
END $$;

-- One controlled source for one purpose and one exact object. The source
-- refers to an existing grantable B3 duty. It confers no underlying read.
CREATE TABLE public.employee_resource_authority (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  authority_id uuid NOT NULL,
  action text NOT NULL,
  purpose text NOT NULL,
  field_scope text NOT NULL,
  quote_version_id uuid,
  attachment_id uuid,
  company_id uuid,
  document_id uuid,
  content_hash text,
  parse_revision integer,
  task_run_id uuid,
  decision_ref text NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  PRIMARY KEY (workspace_id,id),
  CONSTRAINT resource_authority_parent FOREIGN KEY (workspace_id,authority_id)
    REFERENCES public.employee_sharing_binding(workspace_id,authority_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT resource_authority_shape CHECK (
    decision_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
    AND (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$')
    AND (parse_revision IS NULL OR parse_revision>0)
    AND ((action='quote.read' AND field_scope='quote.summary')
      OR (action='attachment.read' AND field_scope='attachment.file')
      OR (action='document.read' AND field_scope='document.summary')
      OR (action='document.download' AND field_scope='document.file')
      OR (action='document.ai' AND field_scope='document.ai')
      OR (action='project.export' AND field_scope='project.summary')
      OR (action='run.result' AND field_scope='run.summary'))
    AND (quote_version_id IS NOT NULL)=(action IN ('quote.read','attachment.read'))
    AND (attachment_id IS NOT NULL)=(action='attachment.read')
    AND (task_run_id IS NOT NULL)=(action='run.result')
    AND (company_id IS NOT NULL)=(action LIKE 'document.%')
    AND (document_id IS NOT NULL)=(action LIKE 'document.%')
    AND (parse_revision IS NOT NULL)=(action LIKE 'document.%')
    AND (content_hash IS NOT NULL)=(action LIKE 'document.%' OR action='attachment.read')
    AND CASE WHEN action LIKE 'document.%' THEN purpose IN ('email','whatsapp','social','site')
             WHEN action='run.result' THEN purpose='run' ELSE purpose='project' END),
  CONSTRAINT resource_authority_validity CHECK (isfinite(valid_from) AND isfinite(expires_at)
    AND valid_from<expires_at AND (revoked_at IS NULL OR (isfinite(revoked_at) AND revoked_at>=valid_from)))
);
CREATE UNIQUE INDEX employee_resource_authority_decision ON public.employee_resource_authority(workspace_id,decision_ref);
CREATE INDEX employee_resource_authority_parent ON public.employee_resource_authority(workspace_id,authority_id);
CREATE INDEX employee_resource_authority_run ON public.employee_resource_authority(workspace_id,task_run_id);

-- Pin the exact existing read proof. Even a replacement grant for the same
-- person, department, object and action requires a fresh resource decision.
CREATE TABLE public.employee_resource_grant (
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  authority_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  request_id uuid NOT NULL,
  share_grant_id uuid,
  member_binding text NOT NULL,
  read_binding text NOT NULL,
  valid_from timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revocation_id uuid,
  PRIMARY KEY (workspace_id,id),
  CONSTRAINT resource_grant_authority FOREIGN KEY (workspace_id,authority_id)
    REFERENCES public.employee_resource_authority(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT resource_grant_recipient FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT resource_grant_share FOREIGN KEY (workspace_id,share_grant_id)
    REFERENCES public.employee_share_grant(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT resource_grant_validity CHECK (
    member_binding ~ '^[0-9a-f]{64}$' AND read_binding ~ '^[0-9a-f]{64}$'
    AND isfinite(valid_from) AND isfinite(expires_at) AND valid_from<expires_at
    AND ((revoked_at IS NULL AND revocation_id IS NULL) OR
         (revoked_at IS NOT NULL AND isfinite(revoked_at) AND revoked_at>=valid_from)))
);
CREATE UNIQUE INDEX employee_resource_grant_active
  ON public.employee_resource_grant(workspace_id,authority_id,membership_id) WHERE revoked_at IS NULL;
CREATE INDEX employee_resource_grant_member ON public.employee_resource_grant(workspace_id,membership_id,revoked_at);
CREATE INDEX employee_resource_grant_share ON public.employee_resource_grant(workspace_id,share_grant_id);

CREATE TABLE public.employee_resource_decision (
  workspace_id uuid NOT NULL,
  request_id uuid NOT NULL,
  issuer_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  operation text NOT NULL,
  fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id,request_id),
  CONSTRAINT resource_decision_issuer FOREIGN KEY (workspace_id,issuer_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT resource_decision_grant FOREIGN KEY (workspace_id,grant_id)
    REFERENCES public.employee_resource_grant(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT resource_decision_shape CHECK (operation IN ('approve','revoke')
    AND fingerprint ~ '^[0-9a-f]{64}$' AND isfinite(created_at))
);
CREATE UNIQUE INDEX employee_resource_decision_once ON public.employee_resource_decision(workspace_id,grant_id,operation);

ALTER TABLE public.employee_resource_authority ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_resource_authority FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_resource_grant ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_resource_grant FORCE ROW LEVEL SECURITY;
ALTER TABLE public.employee_resource_decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_resource_decision FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.employee_resource_authority,public.employee_resource_grant,public.employee_resource_decision
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE POLICY resource_authority_owner ON public.employee_resource_authority TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY resource_grant_owner ON public.employee_resource_grant TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());
CREATE POLICY resource_decision_owner ON public.employee_resource_decision TO CURRENT_USER
  USING(workspace_id=public.current_workspace_id()) WITH CHECK(workspace_id=public.current_workspace_id());

CREATE FUNCTION public.guard_employee_resource() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  prior public.employee_resource_authority%ROWTYPE;
  parent record;
  expected_scope text;
BEGIN
  IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND TG_TABLE_NAME='employee_resource_decision')
    THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_HISTORY_IMMUTABLE'; END IF;
  IF NEW.workspace_id IS NULL OR NEW.workspace_id IS DISTINCT FROM public.current_workspace_id()
    THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_AUTHORITY_INVALID'; END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
      OR (to_jsonb(NEW)-'revoked_at'-'revocation_id') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at'-'revocation_id')
      THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_HISTORY_IMMUTABLE'; END IF;
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME<>'employee_resource_authority' THEN
    IF session_user<>'gain_saas_app' THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_APPROVAL_REQUIRED'; END IF;
    RETURN NEW;
  END IF;
  IF session_user IN ('gain_saas_app','gain_saas_admin') OR current_setting('transaction_isolation')<>'read committed'
    OR NEW.revoked_at IS NOT NULL OR NEW.authority_id IS NULL
    THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_AUTHORITY_INVALID'; END IF;
  expected_scope := CASE NEW.action
    WHEN 'quote.read' THEN 'quote.summary' WHEN 'attachment.read' THEN 'attachment.file'
    WHEN 'document.read' THEN 'document.summary' WHEN 'document.download' THEN 'document.file'
    WHEN 'document.ai' THEN 'document.ai' WHEN 'project.export' THEN 'project.summary'
    WHEN 'run.result' THEN 'run.summary' END;
  IF expected_scope IS NULL OR (NEW.field_scope IS NOT NULL AND NEW.field_scope<>expected_scope)
    OR (NEW.decision_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'
      AND (NEW.content_hash IS NULL OR NEW.content_hash ~ '^[0-9a-f]{64}$')
      AND (NEW.parse_revision IS NULL OR NEW.parse_revision>0)
      AND (NEW.quote_version_id IS NOT NULL)=(NEW.action IN ('quote.read','attachment.read'))
      AND (NEW.attachment_id IS NOT NULL)=(NEW.action='attachment.read')
      AND (NEW.task_run_id IS NOT NULL)=(NEW.action='run.result')
      AND (NEW.company_id IS NOT NULL)=(NEW.action LIKE 'document.%')
      AND (NEW.document_id IS NOT NULL)=(NEW.action LIKE 'document.%')
      AND (NEW.parse_revision IS NOT NULL)=(NEW.action LIKE 'document.%')
      AND (NEW.content_hash IS NOT NULL)=(NEW.action LIKE 'document.%' OR NEW.action='attachment.read')
      AND CASE WHEN NEW.action LIKE 'document.%' THEN NEW.purpose IN ('email','whatsapp','social','site')
               WHEN NEW.action='run.result' THEN NEW.purpose='run' ELSE NEW.purpose='project' END) IS NOT TRUE
    THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_AUTHORITY_INVALID'; END IF;
  NEW.field_scope := expected_scope;
  PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(NEW.workspace_id::text));
  SELECT * INTO prior FROM public.employee_resource_authority
    WHERE workspace_id=NEW.workspace_id AND decision_ref=NEW.decision_ref;
  IF FOUND THEN
    IF (to_jsonb(prior)-'id'-'valid_from'-'revoked_at') IS DISTINCT FROM
       (to_jsonb(NEW)-'id'-'valid_from'-'revoked_at') THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_DECISION_CONFLICT'; END IF;
    RETURN NULL;
  END IF;
  SELECT a.action,a.resource_id INTO parent FROM public.employee_sharing_authority a
    WHERE a.workspace_id=NEW.workspace_id AND a.id=NEW.authority_id;
  IF NOT FOUND OR parent.action<>(CASE WHEN NEW.action='run.result' THEN 'run.read' ELSE 'project.read' END)
    THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_AUTHORITY_INVALID'; END IF;
  PERFORM public.lock_employee_sharing_resource(parent.action,parent.resource_id);
  PERFORM FROM public.employee_sharing_authority a WHERE a.workspace_id=NEW.workspace_id AND a.id=NEW.authority_id
    AND a.revoked_at IS NULL AND a.expires_at>=NEW.expires_at FOR SHARE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM public.employee_sharing_sources(NEW.authority_id,NULL))
    THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_AUTHORITY_INVALID'; END IF;
  IF NEW.task_run_id IS NOT NULL THEN
    PERFORM FROM public.task_run r WHERE r.workspace_id=NEW.workspace_id AND r.id=NEW.task_run_id
      AND r.task_id=parent.resource_id AND r.dispatch_state='CONFIRMED' AND r.engine_run_id IS NOT NULL
      AND isfinite(r.created_at) AND r.created_at AT TIME ZONE 'UTC'<=clock_timestamp() FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_AUTHORITY_INVALID'; END IF;
  ELSIF NEW.company_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.workspace w WHERE w.id=NEW.workspace_id AND w.onboarding_company_id=NEW.company_id
  ) THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_AUTHORITY_INVALID'; END IF;
  NEW.valid_from := clock_timestamp();
  IF (isfinite(NEW.expires_at) AND NEW.valid_from<NEW.expires_at) IS NOT TRUE
    THEN RAISE EXCEPTION 'EMPLOYEE_RESOURCE_AUTHORITY_INVALID'; END IF;
  RETURN NEW;
END $$;

-- B3 already retires sources on changes of issuer or responsibility. Cascade
-- those exact changes and retire a grant when its own recipient proof ends.
CREATE FUNCTION public.retire_employee_resources() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE prior_scope text := current_setting('app.current_workspace_id',true);
BEGIN
  IF TG_TABLE_NAME='task_run' AND TG_OP='UPDATE' THEN
    IF (OLD.workspace_id,OLD.id,OLD.task_id,OLD.engine_run_id,OLD.dispatch_state,OLD.requested_by,
        OLD.plan_id,OLD.attempt,OLD.attempt_key,OLD.engine_request_sha256,OLD.execution_request_sha256,
        OLD.dispatch_snapshot,OLD.created_at) IS NOT DISTINCT FROM
       (NEW.workspace_id,NEW.id,NEW.task_id,NEW.engine_run_id,NEW.dispatch_state,NEW.requested_by,
        NEW.plan_id,NEW.attempt,NEW.attempt_key,NEW.engine_request_sha256,NEW.execution_request_sha256,
        NEW.dispatch_snapshot,NEW.created_at) THEN RETURN NULL; END IF;
  END IF;
  PERFORM set_config('app.current_workspace_id',OLD.workspace_id::text,true);
  IF TG_TABLE_NAME='employee_sharing_authority' THEN
    UPDATE public.employee_resource_authority SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND authority_id=OLD.id AND revoked_at IS NULL;
  ELSIF TG_TABLE_NAME='task_run' THEN
    UPDATE public.employee_resource_authority SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND task_run_id=OLD.id AND revoked_at IS NULL;
  ELSIF TG_TABLE_NAME='employee_resource_authority' THEN
    UPDATE public.employee_resource_grant SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND authority_id=OLD.id AND revoked_at IS NULL;
  ELSIF TG_TABLE_NAME='employee_share_grant' THEN
    UPDATE public.employee_resource_grant SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND share_grant_id=OLD.id AND revoked_at IS NULL;
  ELSE
    UPDATE public.employee_resource_grant g SET revoked_at=clock_timestamp()
      FROM public.employee_resource_authority a
      WHERE g.workspace_id=OLD.workspace_id AND g.membership_id=OLD.membership_id
        AND g.revoked_at IS NULL AND g.share_grant_id IS NULL
        AND a.workspace_id=g.workspace_id AND a.id=g.authority_id
        AND (a.action='run.result')=(TG_TABLE_NAME='employee_task_access');
  END IF;
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
  RETURN NULL;
END $$;

CREATE TRIGGER protect_resource_authority BEFORE INSERT OR UPDATE OR DELETE ON public.employee_resource_authority
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_resource();
CREATE TRIGGER protect_resource_grant BEFORE INSERT OR UPDATE OR DELETE ON public.employee_resource_grant
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_resource();
CREATE TRIGGER protect_resource_decision BEFORE INSERT OR UPDATE OR DELETE ON public.employee_resource_decision
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_resource();
CREATE TRIGGER retire_resource_parent AFTER UPDATE ON public.employee_sharing_authority
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resources();
CREATE TRIGGER retire_resource_source AFTER UPDATE ON public.employee_resource_authority
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resources();
CREATE TRIGGER retire_resource_share AFTER UPDATE ON public.employee_share_grant
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resources();
CREATE TRIGGER retire_resource_project_access AFTER UPDATE OR DELETE ON public.employee_project_access
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resources();
CREATE TRIGGER retire_resource_task_access AFTER UPDATE OR DELETE ON public.employee_task_access
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resources();
CREATE TRIGGER retire_resource_run AFTER UPDATE OR DELETE ON public.task_run
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resources();

-- Resolve with the existing B3 issuer, business object, duty and department
-- checks. A resource approval never widens the underlying sharing source.
CREATE FUNCTION public.employee_resource_sources(candidate uuid,recipient uuid)
RETURNS TABLE(authority_id uuid,issuer_id uuid,resource_id uuid,owner_id uuid,scope text,version text)
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  WITH selected AS MATERIALIZED (
    SELECT a.* FROM public.employee_resource_authority a
    WHERE a.workspace_id=public.current_workspace_id() AND (candidate IS NULL OR a.id=candidate)
      AND a.revoked_at IS NULL AND a.valid_from<=clock_timestamp() AND a.expires_at>clock_timestamp()
      AND (recipient IS NULL OR EXISTS (
        SELECT FROM public.employee_resource_grant g WHERE g.workspace_id=a.workspace_id
          AND g.authority_id=a.id AND g.membership_id=recipient AND g.revoked_at IS NULL AND g.expires_at>clock_timestamp()
      ))
  )
  SELECT a.id,p.issuer_id,p.resource_id,p.owner_id,p.scope,
    encode(sha256(convert_to(jsonb_build_array(a.workspace_id,a.id,a.authority_id,p.version,
      a.action,a.purpose,a.field_scope,a.quote_version_id,a.attachment_id,a.company_id,a.document_id,
      a.content_hash,a.parse_revision,a.task_run_id,extract(epoch FROM a.expires_at),changes.stamp)::text,'UTF8')),'hex')
  FROM selected a
  CROSS JOIN LATERAL public.employee_sharing_sources(a.authority_id,NULL) p
  CROSS JOIN LATERAL (
    SELECT jsonb_build_array(count(*),count(g.revoked_at)) AS stamp FROM public.employee_resource_grant g
    WHERE g.workspace_id=a.workspace_id AND g.authority_id=a.id
  ) changes
  WHERE p.valid_from<=a.valid_from AND p.expires_at>=a.expires_at
    AND (a.company_id IS NULL OR EXISTS (
      SELECT FROM public.workspace w WHERE w.id=a.workspace_id AND w.onboarding_company_id=a.company_id))
    AND ((a.action<>'run.result' AND p.action='project.read') OR
      (a.action='run.result' AND p.action='run.read' AND EXISTS (
        SELECT FROM public.task_run r WHERE r.workspace_id=a.workspace_id AND r.task_id=p.resource_id
          AND r.id=a.task_run_id AND r.dispatch_state='CONFIRMED' AND r.engine_run_id IS NOT NULL
          AND isfinite(r.created_at) AND r.created_at AT TIME ZONE 'UTC'<=clock_timestamp()
      )))
$$;

-- A recipient needs one complete current read path. Bind the exact B3
-- collaboration, the direct project row or the two direct task grants.
-- Never accept a legacy collaborator or a department-wide inference.
CREATE FUNCTION public.employee_resource_reads(candidate uuid,recipient uuid)
RETURNS TABLE(source_id uuid,reader_id uuid,share_grant_id uuid,member_binding text,read_binding text,deadline timestamptz)
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  WITH requested AS MATERIALIZED (
    -- A decision verifies one proposed pair before any grant exists. A list
    -- only verifies the actual pairs in this workspace, never a cross product.
    SELECT candidate AS src, recipient AS reader
    WHERE candidate IS NOT NULL AND recipient IS NOT NULL
    UNION ALL
    SELECT g.authority_id,g.membership_id
    FROM public.employee_resource_grant g
    WHERE candidate IS NULL AND g.workspace_id=public.current_workspace_id()
      AND (recipient IS NULL OR g.membership_id=recipient)
      AND g.revoked_at IS NULL AND g.valid_from<=clock_timestamp() AND g.expires_at>clock_timestamp()
  ), target AS MATERIALIZED (
    SELECT k.src,k.reader,a.workspace_id,a.authority_id,a.action,p.resource_id,b.owner_id,person.job,
      person.binding,r.created_at AT TIME ZONE 'UTC' AS run_created,d.lookback_from,
      greatest(coalesce(m.personal_authority_after,m.created_at AT TIME ZONE 'UTC'),
        u.personal_authority_after,w.personal_authority_after) AS watermark
    FROM requested k JOIN public.employee_resource_authority a ON a.id=k.src
    JOIN public.employee_sharing_authority p ON p.workspace_id=a.workspace_id AND p.id=a.authority_id
    JOIN public.employee_sharing_binding b ON b.workspace_id=p.workspace_id AND b.authority_id=p.id
    JOIN public.membership m ON m.workspace_id=a.workspace_id AND m.id=k.reader
    JOIN public.users u ON u.id=m.user_id JOIN public.workspace w ON w.id=m.workspace_id
    CROSS JOIN LATERAL public.employee_sharing_member(k.reader) person
    LEFT JOIN public.employee_task_responsibility d ON d.workspace_id=a.workspace_id
      AND d.id=b.task_responsibility_id AND d.task_id=p.resource_id AND d.ended_at IS NULL
    LEFT JOIN public.task_run r ON r.workspace_id=a.workspace_id AND r.id=a.task_run_id
      AND r.task_id=d.task_id AND r.dispatch_state='CONFIRMED' AND r.engine_run_id IS NOT NULL
    WHERE a.workspace_id=public.current_workspace_id() AND p.issuer_id<>k.reader
      AND (p.scope='object' OR (p.scope='department' AND person.job='supervisor'
        AND person.department_id=p.department_id))
      AND (a.action<>'run.result' OR (d.id IS NOT NULL AND r.id IS NOT NULL))
  ), shared AS MATERIALIZED (
    -- Resolve the underlying B3 grants once per statement. Each resource keeps
    -- its exact recipient, parent grant, responsibility and time checks below.
    SELECT * FROM public.employee_live_shares(recipient)
  )
  SELECT t.src,t.reader,g.grant_id,t.binding,g.revision,g.expires_at
  FROM target t JOIN shared g ON g.membership_id=t.reader AND g.authority_id=t.authority_id
    AND g.resource_id=t.resource_id AND g.owner_id=t.owner_id
  WHERE (t.action<>'run.result' AND g.action='project.read')
     OR (t.action='run.result' AND g.action='run.read'
       AND t.run_created>=greatest(t.lookback_from,coalesce(g.history_from,g.valid_from)))
  UNION ALL
  SELECT t.src,t.reader,NULL::uuid,t.binding,
    encode(sha256(convert_to(jsonb_build_array(t.workspace_id,t.reader,t.resource_id,t.owner_id,
      p.xmin,p.position,p.scope,p.department_id)::text,'UTF8')),'hex'),'infinity'::timestamptz
  FROM target t JOIN public.employee_project_access p ON p.workspace_id=t.workspace_id
    AND p.membership_id=t.reader AND p.position=t.job AND p.revoked_at IS NULL
  WHERE t.action<>'run.result' AND (t.reader=t.owner_id OR (t.job='admin' AND p.scope='enterprise'))
  UNION ALL
  SELECT t.src,t.reader,NULL::uuid,t.binding,
    encode(sha256(convert_to(jsonb_build_array(t.workspace_id,t.reader,t.resource_id,t.owner_id,
      task.id,run.id,task.scope,run.scope)::text,'UTF8')),'hex'),least(task.expires_at,run.expires_at)
  FROM target t
  JOIN public.employee_task_access task ON task.workspace_id=t.workspace_id AND task.membership_id=t.reader
    AND task.action='task.read' AND task.position=t.job AND task.revoked_at IS NULL
  JOIN public.employee_task_access run ON run.workspace_id=t.workspace_id AND run.membership_id=t.reader
    AND run.action='run.read' AND run.position=t.job AND run.revoked_at IS NULL
  WHERE t.action='run.result' AND least(task.issued_at,run.issued_at)>t.watermark
    AND greatest(task.issued_at,run.issued_at)<=clock_timestamp()
    AND least(task.expires_at,run.expires_at)>clock_timestamp()
    AND ((t.owner_id=t.reader AND t.run_created>=t.lookback_from)
      OR (t.job='admin' AND task.scope='enterprise' AND run.scope='enterprise'))
    AND NOT EXISTS (SELECT FROM public.employee_operation o WHERE o.workspace_id=t.workspace_id
      AND o.membership_id=t.reader AND o.action IN ('pause','resume','assign')
      AND o.created_at>=least(task.issued_at,run.issued_at))
$$;

CREATE FUNCTION public.employee_live_resources(recipient uuid)
RETURNS TABLE(grant_id uuid,authority_id uuid,membership_id uuid,resource_id uuid,owner_id uuid,scope text,
  valid_from timestamptz,expires_at timestamptz,revision text,grant_version text)
LANGUAGE sql VOLATILE SET search_path=pg_catalog,pg_temp AS $$
  SELECT g.id,g.authority_id,g.membership_id,p.resource_id,p.owner_id,p.scope,g.valid_from,g.expires_at,
    encode(sha256(convert_to(jsonb_build_array(g.id,p.version,g.member_binding,g.read_binding,
      extract(epoch FROM g.valid_from),extract(epoch FROM g.expires_at))::text,'UTF8')),'hex'),
    public.employee_share_revision(g.id,g.request_id,g.member_binding)
  FROM public.employee_resource_sources(NULL,recipient) p
  JOIN public.employee_resource_authority a ON a.workspace_id=public.current_workspace_id() AND a.id=p.authority_id
  JOIN public.employee_resource_grant g ON g.workspace_id=a.workspace_id AND g.authority_id=a.id
  JOIN public.employee_resource_reads(NULL,recipient) proof
    ON proof.source_id=g.authority_id AND proof.reader_id=g.membership_id
  WHERE (recipient IS NULL OR g.membership_id=recipient) AND g.revoked_at IS NULL
    AND proof.share_grant_id IS NOT DISTINCT FROM g.share_grant_id
    AND proof.member_binding=g.member_binding AND proof.read_binding=g.read_binding
    AND g.valid_from>=a.valid_from AND g.valid_from<=clock_timestamp()
    AND g.expires_at<=least(a.expires_at,proof.deadline) AND g.expires_at>clock_timestamp()
$$;

-- Return only references and the specific allowlisted profile. The reader
-- validates the original quote, attachment, document or dispatch proof at
-- consumption and rechecks this approval before returning a response.
CREATE FUNCTION public.app_employee_resources(p_member uuid)
RETURNS TABLE(grant_id uuid,action text,resource_id uuid,owner_id uuid,scope text,purpose text,
  quote_version_id uuid,attachment_id uuid,company_id uuid,document_id uuid,content_hash text,
  parse_revision integer,task_run_id uuid,field_scope text,valid_from timestamptz,expires_at timestamptz,revision text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT g.grant_id,a.action,g.resource_id,g.owner_id,g.scope,a.purpose,a.quote_version_id,
    a.attachment_id,a.company_id,a.document_id,a.content_hash,a.parse_revision,a.task_run_id,
    a.field_scope,g.valid_from,g.expires_at,g.revision
  FROM public.employee_live_resources(p_member) g
  JOIN public.employee_resource_authority a ON a.workspace_id=public.current_workspace_id() AND a.id=g.authority_id
  WHERE session_user='gain_saas_app' AND g.membership_id=p_member AND g.expires_at>clock_timestamp()
$$;

CREATE FUNCTION public.app_employee_resource_catalog(p_actor uuid,p_jti text)
RETURNS TABLE(authority_id uuid,action text,resource_id uuid,owner_id uuid,scope text,purpose text,
  quote_version_id uuid,attachment_id uuid,company_id uuid,document_id uuid,content_hash text,
  parse_revision integer,task_run_id uuid,field_scope text,valid_from timestamptz,expires_at timestamptz,version text,
  grant_id uuid,membership_id uuid,grant_valid_from timestamptz,grant_expires_at timestamptz,grant_version text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  WITH actor AS MATERIALIZED (SELECT * FROM public.employee_sharing_actor(p_actor,p_jti))
  SELECT a.id,a.action,p.resource_id,p.owner_id,p.scope,a.purpose,a.quote_version_id,
    a.attachment_id,a.company_id,a.document_id,a.content_hash,a.parse_revision,a.task_run_id,
    a.field_scope,a.valid_from,a.expires_at,p.version,g.grant_id,g.membership_id,g.valid_from,g.expires_at,g.grant_version
  FROM actor x JOIN public.employee_resource_sources(NULL,NULL) p ON p.issuer_id=x.issuer_id
  JOIN public.employee_resource_authority a ON a.workspace_id=public.current_workspace_id() AND a.id=p.authority_id
  LEFT JOIN public.employee_live_resources(NULL) g ON g.authority_id=a.id
  WHERE x.deadline>clock_timestamp() AND a.expires_at>clock_timestamp()
$$;

-- A direct enterprise reader can be distinct from both the issuer and
-- responsible worker. Losing that appointment also closes the approval,
-- including an ambiguous second appointment removed before the next read.
CREATE FUNCTION public.retire_employee_resource_recipient() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  prior_scope text := current_setting('app.current_workspace_id',true);
  affected record;
  subject uuid;
  except_member uuid;
BEGIN
  IF TG_TABLE_NAME='membership' THEN
    IF NEW.status IN ('left','removed','departed','cancelled') THEN RETURN NULL; END IF;
    subject := NEW.user_id;
    except_member := NEW.id;
  ELSIF TG_TABLE_NAME='users' THEN
    IF (OLD.status,OLD.email,OLD.password_hash) IS NOT DISTINCT FROM (NEW.status,NEW.email,NEW.password_hash)
      THEN RETURN NULL; END IF;
    subject := OLD.id;
  ELSE
    IF TG_OP='UPDATE' AND (OLD.workspace_id,OLD.membership_id,OLD.user_id,OLD.activated_at,OLD.revoked_at)
        IS NOT DISTINCT FROM (NEW.workspace_id,NEW.membership_id,NEW.user_id,NEW.activated_at,NEW.revoked_at)
      THEN RETURN NULL; END IF;
    subject := OLD.user_id;
  END IF;
  FOR affected IN SELECT id,workspace_id FROM public.membership
    WHERE user_id=subject AND id IS DISTINCT FROM except_member
  LOOP
    PERFORM set_config('app.current_workspace_id',affected.workspace_id::text,true);
    UPDATE public.employee_resource_grant SET revoked_at=clock_timestamp()
      WHERE workspace_id=affected.workspace_id AND membership_id=affected.id AND revoked_at IS NULL;
  END LOOP;
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
  RETURN NULL;
END $$;
CREATE TRIGGER retire_resource_conflict AFTER INSERT OR UPDATE ON public.membership
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resource_recipient();
CREATE TRIGGER retire_resource_account AFTER UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resource_recipient();
CREATE TRIGGER retire_resource_activation AFTER UPDATE OR DELETE ON public.employee_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_resource_recipient();

CREATE FUNCTION public.app_employee_resource_decide(p_actor uuid,p_jti text,p_request uuid,p_operation text,
  p_authority uuid,p_target uuid,p_grant uuid,p_expires timestamptz,p_reason text,p_version text,p_member_version text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  issuer uuid;
  deadline timestamptz;
  principal uuid;
  previous public.employee_resource_decision%ROWTYPE;
  approved public.employee_resource_grant%ROWTYPE;
  source public.employee_resource_authority%ROWTYPE;
  parent record;
  proof record;
  digest text;
  invalid constant jsonb := '{"code":"VALIDATION_ERROR"}';
  denied constant jsonb := '{"code":"EMPLOYEE_RESOURCE_DENIED"}';
  changed constant jsonb := '{"code":"RESOURCE_CHANGED"}';
  pending constant jsonb := '{"code":"COMPANY_ACCESS_PENDING"}';
BEGIN
  IF ws IS NULL OR session_user<>'gain_saas_app' OR current_setting('transaction_isolation')<>'read committed'
    OR p_actor IS NULL OR p_jti IS NULL OR p_jti='' THEN RETURN pending; END IF;
  IF (p_request IS NOT NULL AND p_version ~ '^[0-9a-f]{64}$'
      AND p_reason=btrim(p_reason) AND char_length(p_reason) BETWEEN 1 AND 200 AND p_reason !~ '[[:cntrl:]]'
      AND ((p_operation='approve' AND p_grant IS NULL AND p_authority IS NOT NULL AND p_target IS NOT NULL
        AND p_member_version ~ '^[0-9a-f]{64}$' AND isfinite(p_expires))
      OR (p_operation='revoke' AND p_grant IS NOT NULL AND p_authority IS NULL AND p_target IS NULL
        AND p_member_version IS NULL AND p_expires IS NULL))) IS NOT TRUE
    THEN RETURN invalid; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(ws::text));
  SELECT a.issuer_id,a.deadline INTO issuer,deadline FROM public.employee_sharing_actor(p_actor,p_jti) a;
  IF issuer IS NULL OR deadline<=clock_timestamp() THEN RETURN pending; END IF;
  digest := encode(sha256(convert_to(jsonb_build_array(ws,p_actor,issuer,p_request,p_operation,
    p_authority,p_target,p_grant,extract(epoch FROM p_expires),p_reason,p_version,p_member_version)::text,'UTF8')),'hex');
  SELECT * INTO previous FROM public.employee_resource_decision d WHERE d.workspace_id=ws AND d.request_id=p_request;
  IF FOUND AND (previous.issuer_id<>issuer OR previous.fingerprint<>digest)
    THEN RETURN '{"code":"REQUEST_CONFLICT"}'::jsonb; END IF;
  IF p_target=issuer THEN RETURN denied; END IF;
  IF p_operation='revoke' OR previous.grant_id IS NOT NULL THEN
    SELECT * INTO approved FROM public.employee_resource_grant g
      WHERE g.workspace_id=ws AND g.id=coalesce(previous.grant_id,p_grant);
    IF NOT FOUND THEN RETURN changed; END IF;
  END IF;

  SELECT p.id,p.issuer_id,p.resource_id,p.action,b.owner_id INTO parent
    FROM public.employee_resource_authority a
    JOIN public.employee_sharing_authority p ON p.workspace_id=a.workspace_id AND p.id=a.authority_id
    JOIN public.employee_sharing_binding b ON b.workspace_id=p.workspace_id AND b.authority_id=p.id
    WHERE a.workspace_id=ws AND a.id=coalesce(p_authority,approved.authority_id);
  IF NOT FOUND OR parent.issuer_id<>issuer THEN RETURN changed; END IF;
  PERFORM public.lock_employee_sharing_resource(parent.action,parent.resource_id);
  FOR principal IN SELECT m.user_id FROM public.membership m JOIN public.users u ON u.id=m.user_id
      WHERE m.workspace_id=ws AND m.id IN (issuer,parent.owner_id,coalesce(p_target,approved.membership_id))
      ORDER BY m.user_id FOR SHARE OF m,u
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('employee-organization-user'),hashtext(principal::text));
  END LOOP;
  PERFORM FROM public.employee_activation a WHERE a.workspace_id=ws
    AND a.membership_id IN (issuer,parent.owner_id,coalesce(p_target,approved.membership_id))
    ORDER BY a.membership_id FOR SHARE;
  PERFORM FROM public.employee_sharing_authority a WHERE a.workspace_id=ws AND a.id=parent.id FOR SHARE;
  IF p_operation='approve' THEN
    PERFORM FROM public.employee_share_grant g WHERE g.workspace_id=ws AND g.authority_id=parent.id
      AND g.membership_id=p_target AND g.revoked_at IS NULL FOR SHARE;
    IF parent.action='run.read' THEN
      PERFORM FROM public.task_run r JOIN public.employee_resource_authority a
        ON a.workspace_id=r.workspace_id AND a.task_run_id=r.id
        WHERE a.workspace_id=ws AND a.id=p_authority FOR SHARE OF r;
      PERFORM FROM public.employee_task_access t WHERE t.workspace_id=ws AND t.membership_id=p_target
        AND t.revoked_at IS NULL ORDER BY t.id FOR SHARE;
    ELSE
      PERFORM FROM public.employee_project_access p WHERE p.workspace_id=ws AND p.membership_id=p_target FOR SHARE;
    END IF;
  END IF;
  SELECT * INTO source FROM public.employee_resource_authority a
    WHERE a.workspace_id=ws AND a.id=coalesce(p_authority,approved.authority_id) FOR SHARE;
  IF NOT FOUND OR public.employee_sharing_issuer() IS DISTINCT FROM issuer OR deadline<=clock_timestamp()
    THEN RETURN pending; END IF;

  IF previous.grant_id IS NOT NULL THEN
    IF NOT EXISTS (SELECT FROM public.employee_resource_sources(source.id,NULL))
      OR NOT EXISTS (SELECT FROM public.employee_sharing_member(approved.membership_id) m
        WHERE m.binding=approved.member_binding)
      OR (p_operation='approve' AND NOT EXISTS (
        SELECT FROM public.employee_live_resources(p_target) g WHERE g.grant_id=approved.id))
      OR (p_operation='revoke' AND approved.revocation_id IS DISTINCT FROM p_request)
      THEN RETURN denied; END IF;
    IF deadline<=clock_timestamp() THEN RETURN pending; END IF;
    RETURN jsonb_build_object('id',approved.id,'replayed',true);
  END IF;

  IF p_operation='revoke' THEN
    UPDATE public.employee_resource_grant g SET revoked_at=clock_timestamp(),revocation_id=p_request
      WHERE g.workspace_id=ws AND g.id=p_grant AND g.revoked_at IS NULL
        AND public.employee_share_revision(g.id,g.request_id,g.member_binding)=p_version
      RETURNING * INTO approved;
    IF NOT FOUND THEN RETURN changed; END IF;
  ELSE
    IF NOT EXISTS (SELECT FROM public.employee_resource_sources(source.id,NULL) a WHERE a.version=p_version)
      OR p_member_version IS DISTINCT FROM public.app_employee_organization_version(p_target)
      OR p_expires<=clock_timestamp() THEN RETURN changed; END IF;
    IF p_expires>source.expires_at THEN RETURN denied; END IF;
    SELECT * INTO proof FROM public.employee_resource_reads(source.id,p_target) x
      WHERE x.source_id=source.id AND x.reader_id=p_target AND x.deadline>=p_expires
      ORDER BY x.share_grant_id NULLS LAST LIMIT 1;
    IF NOT FOUND THEN RETURN denied; END IF;
    IF EXISTS (
      SELECT FROM public.employee_live_resources(p_target) g JOIN public.employee_resource_authority a
        ON a.workspace_id=ws AND a.id=g.authority_id
      WHERE g.resource_id=parent.resource_id AND (a.action,a.purpose,a.quote_version_id,a.attachment_id,
        a.company_id,a.document_id,a.content_hash,a.parse_revision,a.task_run_id) IS NOT DISTINCT FROM
        (source.action,source.purpose,source.quote_version_id,source.attachment_id,
         source.company_id,source.document_id,source.content_hash,source.parse_revision,source.task_run_id)
    ) THEN RETURN changed; END IF;
    IF p_expires<=clock_timestamp() THEN RETURN changed; END IF;
    -- The previous row can only be expired or ineffective at this point.
    UPDATE public.employee_resource_grant SET revoked_at=clock_timestamp()
      WHERE workspace_id=ws AND authority_id=source.id AND membership_id=p_target AND revoked_at IS NULL;
    INSERT INTO public.employee_resource_grant(workspace_id,authority_id,membership_id,request_id,
        share_grant_id,member_binding,read_binding,expires_at)
      VALUES(ws,source.id,p_target,p_request,proof.share_grant_id,proof.member_binding,proof.read_binding,p_expires)
      RETURNING * INTO approved;
  END IF;
  INSERT INTO public.employee_resource_decision(workspace_id,request_id,issuer_id,grant_id,operation,fingerprint)
    VALUES(ws,p_request,issuer,approved.id,p_operation,digest);
  INSERT INTO public.audit_log(id,realm,actor_id,workspace_id,action,target,detail,at)
    VALUES(gen_random_uuid(),'tenant',p_actor::text,ws,'enterprise.resource.' || p_operation,approved.id::text,
      jsonb_build_object('requestId',p_request,'actorMembershipId',issuer,'membershipId',approved.membership_id,
        'authorityId',source.id,'resourceId',parent.resource_id,'action',source.action,'purpose',source.purpose,
        'fieldScope',source.field_scope,'validFrom',approved.valid_from,'expiresAt',approved.expires_at,
        'reason',p_reason),clock_timestamp() AT TIME ZONE 'UTC');
  IF p_operation='approve' AND NOT EXISTS (
    SELECT FROM public.employee_live_resources(p_target) g WHERE g.grant_id=approved.id AND g.expires_at>clock_timestamp()
  ) THEN RAISE SQLSTATE 'P0409'; END IF;
  IF deadline<=clock_timestamp() THEN RAISE SQLSTATE 'P0403'; END IF;
  RETURN jsonb_build_object('id',approved.id,'replayed',false);
EXCEPTION
  WHEN SQLSTATE 'P0403' THEN RETURN pending;
  WHEN SQLSTATE 'P0409' THEN RETURN changed;
END $$;

REVOKE ALL ON FUNCTION public.guard_employee_resource(),public.retire_employee_resources(),
  public.retire_employee_resource_recipient(),public.employee_resource_sources(uuid,uuid),
  public.employee_resource_reads(uuid,uuid),public.employee_live_resources(uuid),
  public.app_employee_resources(uuid),public.app_employee_resource_catalog(uuid,text),
  public.app_employee_resource_decide(uuid,text,uuid,text,uuid,uuid,uuid,timestamptz,text,text,text)
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
GRANT EXECUTE ON FUNCTION public.app_employee_resources(uuid),public.app_employee_resource_catalog(uuid,text),
  public.app_employee_resource_decide(uuid,text,uuid,text,uuid,uuid,uuid,timestamptz,text,text,text) TO gain_saas_app;
COMMIT;
