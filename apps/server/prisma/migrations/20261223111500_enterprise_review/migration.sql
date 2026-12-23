BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF current_user IN ('gain_saas_admin','gain_saas_app') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='membership'
      AND policyname='membership_definer_helper_select' AND current_user=ANY(roles)
  ) THEN RAISE EXCEPTION 'INTAKE_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

-- Pre-tenant grants are independent of workspace grants. No implicit enrollment.
ALTER TABLE public.admin_identity
  ADD COLUMN intake_role text,
  ADD COLUMN intake_expires_at timestamptz,
  ADD CONSTRAINT intake_grant_pair CHECK ((intake_role IS NULL) = (intake_expires_at IS NULL)
    AND (intake_role IS NULL OR intake_role IN ('handler','reviewer'))) NOT VALID;
CREATE TRIGGER admin_intake_revision BEFORE UPDATE OF intake_role, intake_expires_at ON public.admin_identity
  FOR EACH ROW EXECUTE FUNCTION public.admin_rotate_revision();

ALTER TABLE public.enterprise_application ADD COLUMN supplement_prompt text;
CREATE TABLE public.admin_application_review (
  reference uuid PRIMARY KEY REFERENCES public.enterprise_application(reference) ON DELETE RESTRICT ON UPDATE RESTRICT,
  stage text NOT NULL CHECK (stage IN ('received','reviewing','needs_info','pending_review','approved','rejected','disputed')),
  kind text NOT NULL DEFAULT 'initial' CHECK (kind IN ('initial','transfer','recovery','dispute')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  submitted_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  handler_id uuid,
  handler_revision text,
  evidence text,
  reason text,
  subject_key text,
  target_workspace_id uuid,
  target_revision text,
  CHECK (stage NOT IN ('pending_review','approved') OR
    (handler_id IS NOT NULL AND handler_revision IS NOT NULL AND evidence IS NOT NULL AND subject_key IS NOT NULL AND kind <> 'dispute'))
);
CREATE INDEX admin_review_queue ON public.admin_application_review (stage,updated_at DESC,reference);
CREATE UNIQUE INDEX admin_review_initial_subject ON public.admin_application_review(subject_key)
  WHERE stage='approved' AND kind='initial';
CREATE UNIQUE INDEX admin_review_target ON public.admin_application_review(target_revision)
  WHERE stage='approved' AND kind IN ('transfer','recovery');
CREATE TABLE public.admin_application_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference uuid NOT NULL REFERENCES public.admin_application_review(reference) ON DELETE RESTRICT ON UPDATE RESTRICT,
  actor_id uuid, action text NOT NULL, version integer NOT NULL, request_id uuid,
  content text, at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(reference,request_id)
);
CREATE INDEX admin_review_history ON public.admin_application_audit(reference,at);
REVOKE ALL ON public.admin_application_review, public.admin_application_audit FROM PUBLIC, gain_saas_app;

-- Scoped definer reads only. The management login cannot read the public intake
-- tables, verification secrets, operational credentials, or enterprise registry.
CREATE FUNCTION public.admin_intake_actor(actor uuid)
RETURNS TABLE(role text,expires_at timestamptz,identity_revision uuid,operator_revision text,email text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT i.intake_role,i.intake_expires_at,i.revision,u.xmin::text,u.email
  FROM public.admin_identity i JOIN public.ops_user u ON u.id=i.ops_user_id
  WHERE session_user='gain_saas_admin' AND i.ops_user_id=actor
    AND actor=NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid
    AND u.status='active' AND i.revoked_at IS NULL AND i.intake_role IS NOT NULL
    AND i.intake_expires_at>clock_timestamp() FOR SHARE OF i,u
$$;

-- Seed the queue for pre-existing applications without inferring any verification.
CREATE POLICY intake_definer_read ON public.enterprise_application FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY intake_definer_update ON public.enterprise_application FOR UPDATE TO CURRENT_USER
  USING (true) WITH CHECK (true);
CREATE POLICY supplement_definer ON public.enterprise_supplement FOR SELECT TO CURRENT_USER USING (true);
-- A historical closure has no attributable decision. Never guess its outcome or reopen it.
DO $$ BEGIN
  IF EXISTS (SELECT FROM public.enterprise_application WHERE status='closed') THEN
    RAISE EXCEPTION 'RECONCILE_HISTORICAL_CLOSED_INTAKE';
  END IF;
END $$;
INSERT INTO public.admin_application_review(reference,stage,submitted_at,updated_at)
  SELECT reference,status,submitted_at,submitted_at
  FROM public.enterprise_application;

ALTER TABLE public.admin_application_review ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_application_review FORCE ROW LEVEL SECURITY;
ALTER TABLE public.admin_application_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_application_audit FORCE ROW LEVEL SECURITY;
CREATE POLICY review_definer ON public.admin_application_review TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY review_audit_definer ON public.admin_application_audit FOR INSERT TO CURRENT_USER WITH CHECK (true);
CREATE POLICY review_access ON public.admin_application_review USING (
  current_user='gain_saas_admin' AND EXISTS (
    SELECT FROM public.admin_intake_actor(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid))
  AND (target_workspace_id IS NULL OR target_workspace_id IN (
    SELECT g.workspace_id FROM public.admin_locked_grants(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid) g
    WHERE g.role IN ('operator','reviewer','support')))
);
CREATE POLICY review_audit_read ON public.admin_application_audit FOR SELECT USING (
  current_user='gain_saas_admin' AND EXISTS (
    SELECT FROM public.admin_intake_actor(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid))
  AND EXISTS (SELECT FROM public.admin_application_review r WHERE r.reference=admin_application_audit.reference)
);
CREATE POLICY review_audit_write ON public.admin_application_audit FOR INSERT WITH CHECK (
  current_user='gain_saas_admin' AND actor_id=NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid
  AND EXISTS (SELECT FROM public.admin_intake_actor(actor_id))
  AND EXISTS (SELECT FROM public.admin_application_review r WHERE r.reference=admin_application_audit.reference)
);

CREATE FUNCTION public.admin_intake_source(ref uuid)
RETURNS TABLE(request_id uuid,payload text,supplements jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user <> 'gain_saas_admin' OR NOT EXISTS (
    SELECT FROM public.admin_intake_actor(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid)
  ) THEN RETURN; END IF;
  -- Same lock order as the public supplement transaction. Read in a fresh statement after the lock.
  PERFORM 1 FROM public.enterprise_application a WHERE a.reference=ref FOR UPDATE;
  IF EXISTS (SELECT FROM public.admin_application_review r WHERE r.reference=ref
      AND r.target_workspace_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM public.admin_locked_grants(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid) g
        WHERE g.workspace_id=r.target_workspace_id AND g.role IN ('operator','reviewer','support')))
  THEN RETURN; END IF;
  RETURN QUERY SELECT a.request_id,a.payload,COALESCE((
    SELECT jsonb_agg(jsonb_build_object('requestId',s.request_id,'payload',s.payload,'createdAt',s.created_at)
      ORDER BY s.created_at,s.id) FROM public.enterprise_supplement s WHERE s.reference=ref
  ),'[]'::jsonb) FROM public.enterprise_application a WHERE a.reference=ref;
END $$;

CREATE POLICY enterprise_review_read ON public.enterprise FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY enterprise_review_lock ON public.enterprise FOR UPDATE TO CURRENT_USER USING (true) WITH CHECK (false);
CREATE FUNCTION public.admin_intake_target(target uuid,region text,number text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor uuid := NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid;
DECLARE result text;
BEGIN
  IF session_user <> 'gain_saas_admin' OR NOT EXISTS (SELECT FROM public.admin_intake_actor(actor)) THEN RETURN NULL; END IF;
  IF target IS NULL THEN
    IF EXISTS (SELECT FROM public.enterprise e WHERE upper(btrim(normalize(e.registration_region,NFKC)))=region
      AND upper(btrim(normalize(e.registration_number,NFKC)))=number) THEN RETURN 'duplicate'; END IF;
    RETURN 'new';
  END IF;
  IF NOT EXISTS (SELECT FROM public.admin_locked_grants(actor) g
    WHERE g.workspace_id=target AND g.role IN ('operator','reviewer','support')) THEN RETURN NULL; END IF;
  SELECT e.id::text || '/' || e.xmin::text || '/' || e.owner_membership_id::text INTO result
    FROM public.enterprise e WHERE e.workspace_id=target AND e.verification_status='verified'
      AND upper(btrim(normalize(e.registration_region,NFKC)))=region AND upper(btrim(normalize(e.registration_number,NFKC)))=number
    FOR SHARE;
  RETURN result;
END $$;

CREATE FUNCTION public.intake_queue_sync() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE next_version integer;
BEGIN
  IF TG_TABLE_NAME='enterprise_application' THEN
    INSERT INTO public.admin_application_review(reference,stage,submitted_at,updated_at)
      VALUES (NEW.reference,'received',NEW.submitted_at,NEW.submitted_at);
  ELSE
    -- New evidence supersedes a pending proposal even if submitted outside the UI.
    UPDATE public.admin_application_review
      SET version=version+1, updated_at=clock_timestamp(), evidence=NULL, target_revision=NULL,
          subject_key=CASE WHEN stage='disputed' THEN subject_key END,
          reason=CASE WHEN stage='disputed' THEN reason END,
          stage=CASE WHEN stage IN ('received','disputed') THEN stage ELSE 'reviewing' END
      WHERE reference=NEW.reference AND stage NOT IN ('approved','rejected')
      RETURNING version INTO next_version;
    IF NOT FOUND THEN RAISE EXCEPTION 'APPLICATION_CLOSED'; END IF;
    INSERT INTO public.admin_application_audit(reference,action,version)
      VALUES(NEW.reference,'supplement',next_version);
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.intake_progress_sync() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF OLD.target_workspace_id IS NOT NULL AND NEW.target_workspace_id IS DISTINCT FROM OLD.target_workspace_id THEN
    RAISE EXCEPTION 'REVIEW_TARGET_IMMUTABLE';
  END IF;
  UPDATE public.enterprise_application SET status=CASE
      WHEN NEW.stage IN ('approved','rejected') THEN 'closed'
      WHEN NEW.stage IN ('received','needs_info') THEN NEW.stage ELSE 'reviewing' END,
    supplement_prompt=CASE WHEN NEW.stage='needs_info' THEN NEW.reason END
    WHERE reference=NEW.reference;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.admin_intake_actor(uuid), public.admin_intake_source(uuid),
  public.admin_intake_target(uuid,text,text), public.intake_queue_sync(), public.intake_progress_sync()
  FROM PUBLIC, gain_saas_app;
CREATE TRIGGER intake_received AFTER INSERT ON public.enterprise_application
  FOR EACH ROW EXECUTE FUNCTION public.intake_queue_sync();
CREATE TRIGGER intake_supplement AFTER INSERT ON public.enterprise_supplement
  FOR EACH ROW EXECUTE FUNCTION public.intake_queue_sync();
CREATE TRIGGER intake_progress AFTER UPDATE ON public.admin_application_review
  FOR EACH ROW EXECUTE FUNCTION public.intake_progress_sync();
COMMIT;
