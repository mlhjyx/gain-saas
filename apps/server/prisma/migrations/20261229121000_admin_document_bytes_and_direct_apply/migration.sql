BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF current_user IN ('gain_saas_admin', 'gain_saas_app') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'membership'
      AND policyname = 'membership_definer_helper_select' AND current_user = ANY(roles)
  ) THEN RAISE EXCEPTION 'EXECUTION_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

-- Per-workspace byte ceiling on entitlement & change records + direct single-actor apply mode.
ALTER TABLE public.admin_document_entitlement
  ADD COLUMN max_bytes_per_workspace bigint,
  ADD CONSTRAINT admin_document_entitlement_bytes_bound CHECK (
    max_bytes_per_workspace IS NULL
    OR (max_bytes_per_workspace BETWEEN 1048576 AND 1099511627776)
  ) NOT VALID;

ALTER TABLE public.admin_document_change
  ADD COLUMN max_bytes_per_workspace bigint,
  ADD COLUMN mode text NOT NULL DEFAULT 'two_person',
  ADD CONSTRAINT admin_document_change_bytes_bound CHECK (
    max_bytes_per_workspace IS NULL
    OR (max_bytes_per_workspace BETWEEN 1048576 AND 1099511627776)
  ) NOT VALID,
  ADD CONSTRAINT admin_document_change_mode_check CHECK (
    mode IN ('two_person', 'direct')
  ) NOT VALID;

DO $$
DECLARE r record;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.admin_document_change'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ~ 'reviewer\s*<>\s*requester'
  LOOP
    EXECUTE format('ALTER TABLE public.admin_document_change DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE public.admin_document_change
  ADD CONSTRAINT admin_document_change_reviewer_bound CHECK (
    (mode = 'direct' AND reviewer IS NOT NULL AND reviewer = requester AND state <> 'proposed')
    OR (mode = 'two_person' AND (reviewer IS NULL OR reviewer <> requester))
  ) NOT VALID;

-- Protect managed workspace bytes quota as well as document counts from legacy /ops writes.
CREATE OR REPLACE FUNCTION public.protect_managed_document_limits() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF current_user = 'gain_saas_app' AND EXISTS
    (SELECT 1 FROM public.admin_document_entitlement WHERE workspace_id = NEW.workspace_id) AND
    (TG_OP = 'INSERT'
      OR NEW.max_documents_per_workspace <> OLD.max_documents_per_workspace
      OR NEW.max_documents_per_company <> OLD.max_documents_per_company
      OR NEW.max_bytes_per_workspace <> OLD.max_bytes_per_workspace) THEN
    RAISE EXCEPTION 'Document limits managed separately' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;

-- Changing the category, releasing a dispute or receiving a supplement must never
-- turn the same sensitive application into an ordinary single-handler decision.
-- This column is maintained by the database, outside the admin role's UPDATE list.
ALTER TABLE public.admin_application_review
  ADD COLUMN independent_review_required boolean NOT NULL DEFAULT false;

CREATE FUNCTION public.retain_independent_review() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  NEW.independent_review_required := NEW.kind <> 'initial' OR NEW.stage = 'disputed'
    OR NEW.target_workspace_id IS NOT NULL;
  IF TG_OP = 'UPDATE' THEN
    NEW.independent_review_required := NEW.independent_review_required OR OLD.independent_review_required
      OR OLD.kind <> 'initial' OR OLD.stage = 'disputed' OR OLD.target_workspace_id IS NOT NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.retain_independent_review() FROM PUBLIC;
CREATE TRIGGER retain_independent_review BEFORE INSERT OR UPDATE ON public.admin_application_review
  FOR EACH ROW EXECUTE FUNCTION public.retain_independent_review();

-- Allow single-actor direct execution ONLY for standard initial onboarding (`kind = 'initial'`),
-- while preserving strict two-person separation (`reviewer` <> `handler_id`) for `transfer` and `recovery`.
-- All clearance binding, deferred audit receipt, dispute freeze and owner self-activation invariants remain intact.
CREATE OR REPLACE FUNCTION public.admin_execute_enterprise(ref uuid, expected integer, legal text, region text, reg_no text,
  successor text, binding text, subject_keys text[], apply_change boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  actor uuid := NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid;
  actor_role text;
  r public.admin_application_review%ROWTYPE;
  ws uuid;
  employee uuid;
  incoming uuid;
  previous uuid;
  former_user uuid;
BEGIN
  IF session_user <> 'gain_saas_admin' THEN RETURN false; END IF;
  SELECT a.role INTO actor_role FROM public.admin_intake_actor(actor) a;
  IF actor_role IS NULL OR actor_role NOT IN ('handler','reviewer') THEN RETURN false; END IF;
  -- A preview is advisory. Only a write must serialize other approvals and
  -- clearance consumption. The caller already holds this application's row.
  IF apply_change IS TRUE THEN
    PERFORM pg_advisory_xact_lock(hashtext('enterprise-review-approval'));
    PERFORM 1 FROM public.admin_application_review WHERE reference=ref FOR UPDATE;
    PERFORM 1 FROM public.enterprise_execution_clearance WHERE reference=ref AND review_version=expected FOR UPDATE;
  END IF;
  SELECT * INTO r FROM public.admin_application_review WHERE reference=ref AND stage='approved'
    AND version=expected AND subject_key=ANY(subject_keys);
  IF NOT FOUND OR r.handler_id IS NULL THEN RETURN false; END IF;
  IF r.kind = 'initial' THEN
    IF NOT ((actor_role = 'reviewer' AND r.handler_id <> actor)
         OR (actor_role = 'handler' AND r.handler_id = actor AND r.target_workspace_id IS NULL
             AND NOT r.independent_review_required
             AND NOT EXISTS (SELECT FROM public.admin_application_audit a
               WHERE a.reference=ref AND a.action IN ('flag','request_resolution','resolve')))) THEN
      RETURN false;
    END IF;
  ELSIF actor_role <> 'reviewer' OR r.handler_id = actor THEN
    RETURN false;
  END IF;
  IF NOT EXISTS (SELECT FROM public.admin_application_audit a WHERE a.reference=ref
      AND a.action='approve' AND a.actor_id=actor AND a.version=expected) THEN RETURN false; END IF;
  PERFORM 1 FROM public.enterprise_execution_clearance WHERE reference=ref AND review_version=expected
    AND approved_evidence=r.evidence AND revoked_at IS NULL AND executed_at IS NULL
    AND expires_at>clock_timestamp();
  IF NOT FOUND OR EXISTS (SELECT FROM public.enterprise_execution_clearance WHERE reference=ref AND executed_at IS NOT NULL)
    OR EXISTS (SELECT FROM public.admin_application_review q WHERE q.stage='disputed'
      AND (q.subject_key=ANY(subject_keys) OR q.target_workspace_id=r.target_workspace_id))
    OR NULLIF(btrim(successor),'') IS NULL OR NULLIF(btrim(legal),'') IS NULL
    OR NULLIF(btrim(region),'') IS NULL OR NULLIF(btrim(reg_no),'') IS NULL
    THEN RETURN false; END IF;

  ws := COALESCE(r.target_workspace_id,gen_random_uuid());
  IF apply_change IS TRUE THEN
    PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(ws::text));
  ELSIF r.target_workspace_id IS NOT NULL AND NOT pg_try_advisory_xact_lock_shared(
      hashtext('workspace-membership'),hashtext(ws::text)) THEN
    RETURN false;
  END IF;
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

COMMIT;
