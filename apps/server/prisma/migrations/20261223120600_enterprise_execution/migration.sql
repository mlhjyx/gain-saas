BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $$ BEGIN
  IF current_user IN ('gain_saas_admin','gain_saas_app') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='membership'
      AND policyname='membership_definer_helper_select' AND current_user=ANY(roles)
  ) THEN RAISE EXCEPTION 'EXECUTION_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

-- Only a trusted, separately authorized service confirmation can create a row.
-- Neither web nor the management role can issue, renew or edit it.
CREATE TABLE public.enterprise_execution_clearance (
  reference uuid NOT NULL REFERENCES public.admin_application_review(reference) ON DELETE RESTRICT ON UPDATE RESTRICT,
  review_version integer NOT NULL CHECK (review_version>0),
  service_reference text NOT NULL UNIQUE CHECK (length(btrim(service_reference)) BETWEEN 1 AND 160),
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  revoked_at timestamptz,
  approved_evidence text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  issued_by text NOT NULL DEFAULT session_user,
  executed_at timestamptz,
  executed_by uuid,
  workspace_id uuid,
  previous_owner_id uuid,
  owner_id uuid,
  PRIMARY KEY (reference,review_version),
  CHECK ((executed_at IS NULL AND executed_by IS NULL AND workspace_id IS NULL AND owner_id IS NULL)
    OR (executed_at IS NOT NULL AND executed_by IS NOT NULL AND workspace_id IS NOT NULL AND owner_id IS NOT NULL))
);
CREATE UNIQUE INDEX enterprise_execution_once ON public.enterprise_execution_clearance(reference)
  WHERE executed_at IS NOT NULL;
REVOKE ALL ON public.enterprise_execution_clearance FROM PUBLIC,gain_saas_app;
ALTER TABLE public.enterprise_execution_clearance ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_execution_clearance FORCE ROW LEVEL SECURITY;
CREATE POLICY execution_owner ON public.enterprise_execution_clearance TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY execution_audit_read ON public.admin_application_audit FOR SELECT TO CURRENT_USER USING (true);

CREATE FUNCTION public.bind_execution_clearance() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  NEW.issued_at := clock_timestamp();
  NEW.issued_by := session_user;
  SELECT r.evidence INTO NEW.approved_evidence FROM public.admin_application_review r
    WHERE r.reference=NEW.reference AND r.stage='approved' AND r.version=NEW.review_version
      AND NOT EXISTS (SELECT FROM public.enterprise_execution_clearance c
        WHERE c.reference=r.reference AND c.executed_at IS NOT NULL)
    FOR SHARE;
  IF NOT FOUND OR NEW.executed_at IS NOT NULL THEN RAISE EXCEPTION 'APPROVAL_REQUIRED'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER bind_execution_clearance BEFORE INSERT ON public.enterprise_execution_clearance
  FOR EACH ROW EXECUTE FUNCTION public.bind_execution_clearance();

-- The application writes the encrypted audit after the tenant changes. Even
-- a direct call to the procedure cannot commit without the matching decision.
CREATE FUNCTION public.check_execution_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM public.admin_application_review r JOIN public.admin_application_audit a
      ON a.reference=r.reference AND a.version=r.version
    WHERE r.reference=NEW.reference AND r.version=NEW.review_version+1 AND r.stage='approved'
      AND r.evidence=NEW.approved_evidence AND a.action='execute' AND a.actor_id=NEW.executed_by
      AND a.request_id IS NOT NULL AND a.content LIKE 'enc:v2:%'
  ) THEN RAISE EXCEPTION 'EXECUTION_AUDIT_REQUIRED'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER execution_receipt_required AFTER UPDATE ON public.enterprise_execution_clearance
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
  WHEN (OLD.executed_at IS NULL AND NEW.executed_at IS NOT NULL)
  EXECUTE FUNCTION public.check_execution_receipt();

-- Bind both employments and both login identities to the reviewed proposal.
-- A reused address or an intervening role/status change requires fresh review.
CREATE FUNCTION public.admin_execution_candidate(ws uuid, successor text, operation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid := NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid;
DECLARE binding text;
BEGIN
  IF session_user <> 'gain_saas_admin' OR operation NOT IN ('transfer','recovery')
     OR NOT EXISTS (SELECT FROM public.admin_intake_actor(actor))
     OR NOT EXISTS (SELECT FROM public.admin_locked_grants(actor) g WHERE g.workspace_id=ws
                    AND g.role IN ('operator','reviewer','support')) THEN RETURN NULL; END IF;
  PERFORM set_config('app.current_workspace_id',ws::text,true);
  SELECT concat_ws('/',m.id,m.user_id,m.xmin,u.xmin,prev.id,prev.user_id,prev.xmin,old_account.xmin)
    INTO binding FROM public.enterprise e
    JOIN public.membership prev ON prev.workspace_id=e.workspace_id AND prev.id=e.owner_membership_id
    JOIN public.users old_account ON old_account.id=prev.user_id
    JOIN public.membership m ON m.workspace_id=e.workspace_id AND m.id<>prev.id
    JOIN public.users u ON u.id=m.user_id
    WHERE e.workspace_id=ws AND e.verification_status='verified'
      AND lower(btrim(u.email))=lower(btrim(successor))
      AND (SELECT count(*) FROM public.users x WHERE lower(btrim(x.email))=lower(btrim(successor)))=1
      AND m.status='active' AND public.app_can_login_workspace(m.user_id,ws)
      AND prev.role='admin' AND (prev.status='active' OR (operation='recovery' AND prev.status='paused'))
      AND (operation='recovery' OR public.app_can_login_workspace(prev.user_id,ws))
    FOR SHARE OF m,u,prev,old_account;
  RETURN binding;
END $$;

CREATE FUNCTION public.admin_execution_state(ref uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid := NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid;
DECLARE r public.admin_application_review%ROWTYPE;
DECLARE c public.enterprise_execution_clearance%ROWTYPE;
BEGIN
  IF session_user <> 'gain_saas_admin' OR NOT EXISTS (SELECT FROM public.admin_intake_actor(actor))
    THEN RETURN NULL; END IF;
  SELECT * INTO r FROM public.admin_application_review WHERE reference=ref AND stage='approved';
  IF NOT FOUND OR (r.target_workspace_id IS NOT NULL AND NOT EXISTS (
    SELECT FROM public.admin_locked_grants(actor) g WHERE g.workspace_id=r.target_workspace_id
      AND g.role IN ('operator','reviewer','support'))) THEN RETURN NULL; END IF;
  SELECT * INTO c FROM public.enterprise_execution_clearance WHERE reference=ref AND executed_at IS NOT NULL;
  IF FOUND THEN RETURN jsonb_build_object('state','completed','workspaceId',c.workspace_id,'executedAt',c.executed_at); END IF;
  IF EXISTS (SELECT FROM public.enterprise_execution_clearance
    WHERE reference=ref AND review_version=r.version AND revoked_at IS NULL AND expires_at>clock_timestamp()
      AND approved_evidence=r.evidence) THEN RETURN jsonb_build_object('state','ready'); END IF;
  RETURN jsonb_build_object('state','waiting');
END $$;

-- Caller holds the public application row before entering this function.
-- Lock order matches review and tenant membership writers. Tenant effects,
-- consumption, version increment and the encrypted audit share one transaction.
CREATE FUNCTION public.admin_execute_enterprise(ref uuid, expected integer, legal text, region text, reg_no text,
  successor text, binding text, subject_keys text[], apply_change boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  actor uuid := NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid;
  r public.admin_application_review%ROWTYPE;
  ws uuid;
  employee uuid;
  incoming uuid;
  previous uuid;
  former_user uuid;
BEGIN
  IF session_user <> 'gain_saas_admin' OR NOT EXISTS (
    SELECT FROM public.admin_intake_actor(actor) a WHERE a.role='reviewer'
  ) THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('enterprise-review-approval'));
  SELECT * INTO r FROM public.admin_application_review WHERE reference=ref AND stage='approved'
    AND version=expected AND handler_id<>actor AND subject_key=ANY(subject_keys) FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT FROM public.admin_application_audit a WHERE a.reference=ref
      AND a.action='approve' AND a.actor_id=actor AND a.version=expected) THEN RETURN false; END IF;
  PERFORM 1 FROM public.enterprise_execution_clearance WHERE reference=ref AND review_version=expected
    AND approved_evidence=r.evidence AND revoked_at IS NULL AND executed_at IS NULL
    AND expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT FROM public.enterprise_execution_clearance WHERE reference=ref AND executed_at IS NOT NULL)
    OR EXISTS (SELECT FROM public.admin_application_review q WHERE q.stage='disputed'
      AND (q.subject_key=ANY(subject_keys) OR q.target_workspace_id=r.target_workspace_id))
    OR NULLIF(btrim(successor),'') IS NULL OR NULLIF(btrim(legal),'') IS NULL
    OR NULLIF(btrim(region),'') IS NULL OR NULLIF(btrim(reg_no),'') IS NULL
    THEN RETURN false; END IF;

  ws := COALESCE(r.target_workspace_id,gen_random_uuid());
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'), hashtext(ws::text));
  PERFORM set_config('app.current_workspace_id',ws::text,true);
  IF r.kind='initial' AND r.target_workspace_id IS NULL AND r.target_revision='new' THEN
    IF EXISTS (SELECT FROM public.enterprise e WHERE upper(btrim(normalize(e.registration_region,NFKC)))=region
        AND upper(btrim(normalize(e.registration_number,NFKC)))=reg_no)
      OR EXISTS (SELECT FROM public.users u WHERE lower(btrim(u.email))=lower(btrim(successor)))
      THEN RETURN false; END IF;
    IF apply_change IS NOT TRUE THEN
      -- Clearance may have expired while waiting for the membership or identity locks.
      RETURN (public.admin_execution_state(ref)->>'state')='ready';
    END IF;
    employee := gen_random_uuid();
    incoming := gen_random_uuid();
    INSERT INTO public.users(id,email,status,password_hash,updated_at)
      VALUES(employee,lower(btrim(successor)),'pending_activation',NULL,now());
    INSERT INTO public.workspace(id,name,updated_at) VALUES(ws,legal,now());
    INSERT INTO public.followup_workspace_class(workspace_id,class,version,basis_code)
      VALUES(ws,'unclassified',1,'provisioning');
    INSERT INTO public.workspace_registry(workspace_id,enabled,updated_at) VALUES(ws,false,now());
    INSERT INTO public.membership(id,user_id,workspace_id,role,status)
      VALUES(incoming,employee,ws,'admin','pending_activation');
    INSERT INTO public.enterprise(id,workspace_id,legal_name,registration_region,registration_number,
       verification_status,owner_membership_id,updated_at)
      VALUES(gen_random_uuid(),ws,legal,region,reg_no,'verified',incoming,now());
  ELSIF r.kind IN ('transfer','recovery') AND r.target_workspace_id IS NOT NULL THEN
    IF binding IS NULL OR public.admin_execution_candidate(ws,successor,r.kind) IS DISTINCT FROM binding
      OR public.admin_intake_target(ws,region,reg_no) IS DISTINCT FROM r.target_revision
      THEN RETURN false; END IF;
    IF apply_change IS NOT TRUE THEN
      -- Clearance may have expired while waiting for the membership or identity locks.
      RETURN (public.admin_execution_state(ref)->>'state')='ready';
    END IF;
    SELECT e.owner_membership_id INTO previous FROM public.enterprise e
      WHERE e.workspace_id=ws AND e.verification_status='verified' FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT m.user_id INTO STRICT former_user FROM public.membership m WHERE m.id=previous AND m.workspace_id=ws;
    SELECT m.id,m.user_id INTO STRICT incoming,employee FROM public.membership m
      JOIN public.users u ON u.id=m.user_id WHERE m.workspace_id=ws AND lower(btrim(u.email))=lower(btrim(successor));
    UPDATE public.membership SET role='admin' WHERE id=incoming AND workspace_id=ws;
    UPDATE public.membership SET role='member',status=CASE WHEN r.kind='recovery' THEN 'paused' ELSE 'active' END
      WHERE id=previous AND workspace_id=ws;
    UPDATE public.enterprise SET owner_membership_id=incoming,updated_at=clock_timestamp() WHERE workspace_id=ws;
    UPDATE public.session SET revoked_at=clock_timestamp() WHERE realm='tenant' AND subject_type='user'
      AND lower(subject_id) IN (employee::text,former_user::text) AND (workspace_id=ws OR workspace_id IS NULL)
      AND revoked_at IS NULL;
  ELSE RETURN false;
  END IF;

  UPDATE public.enterprise_execution_clearance
    SET executed_at=clock_timestamp(),executed_by=actor,workspace_id=ws,previous_owner_id=previous,owner_id=incoming
    WHERE reference=ref AND review_version=expected AND expires_at>clock_timestamp() AND revoked_at IS NULL
      AND executed_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'CLEARANCE_EXPIRED' USING ERRCODE='23514'; END IF;
  RETURN true;
EXCEPTION WHEN unique_violation OR check_violation THEN RETURN false;
END $$;

REVOKE ALL ON FUNCTION public.check_execution_receipt(),public.bind_execution_clearance(),public.admin_execution_candidate(uuid,text,text),
  public.admin_execution_state(uuid),public.admin_execute_enterprise(uuid,integer,text,text,text,text,text,text[],boolean)
  FROM PUBLIC,gain_saas_app;
COMMIT;
