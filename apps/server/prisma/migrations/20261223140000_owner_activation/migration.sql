BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF current_user IN ('gain_saas_admin','gain_saas_app') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='membership'
      AND policyname='membership_definer_helper_select' AND current_user=ANY(roles)
  ) THEN RAISE EXCEPTION 'ACTIVATION_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

-- A single reservation per original execution. No additional employee or seat.
CREATE TABLE public.enterprise_owner_activation (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  enterprise_id uuid NOT NULL UNIQUE REFERENCES public.enterprise(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  user_id uuid NOT NULL UNIQUE REFERENCES public.users(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  membership_id uuid NOT NULL UNIQUE REFERENCES public.membership(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  reference uuid NOT NULL UNIQUE REFERENCES public.admin_application_review(reference) ON DELETE RESTRICT ON UPDATE RESTRICT,
  attempt uuid,
  binding text,
  code_hash text,
  ticket_hash text,
  expires_at timestamptz,
  verified_at timestamptz,
  revoked_at timestamptz,
  activated_at timestamptz,
  CHECK ((expires_at IS NULL AND code_hash IS NULL AND ticket_hash IS NULL)
      OR (expires_at IS NOT NULL AND attempt IS NOT NULL AND binding IS NOT NULL
          AND (code_hash IS NULL OR ticket_hash IS NULL) AND activated_at IS NULL AND revoked_at IS NULL))
);
REVOKE ALL ON public.enterprise_owner_activation FROM PUBLIC,gain_saas_app;
ALTER TABLE public.enterprise_owner_activation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.enterprise_owner_activation FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_activation_definer ON public.enterprise_owner_activation TO CURRENT_USER USING (true) WITH CHECK (true);
CREATE POLICY owner_activation_scope ON public.enterprise_owner_activation FOR SELECT TO gain_saas_app
  USING (workspace_id=public.current_workspace_id());
GRANT SELECT(workspace_id) ON public.enterprise_owner_activation TO gain_saas_app;

-- Bind at provisioning time. Existing unmodified D receipts are eligible for
-- backfill only if identities still match the original creation transaction.
CREATE FUNCTION public.reserve_initial_owner() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  INSERT INTO public.enterprise_owner_activation(workspace_id,enterprise_id,user_id,membership_id,reference)
    SELECT e.workspace_id,e.id,m.user_id,m.id,NEW.reference
    FROM public.enterprise e JOIN public.membership m ON m.workspace_id=e.workspace_id AND m.id=e.owner_membership_id
    JOIN public.users u ON u.id=m.user_id
    WHERE e.workspace_id=NEW.workspace_id AND e.verification_status='verified' AND m.id=NEW.owner_id
      AND m.role='admin' AND m.status='pending_activation' AND u.status='pending_activation' AND u.password_hash IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'INITIAL_OWNER_REQUIRED'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reserve_initial_owner AFTER UPDATE OF executed_at ON public.enterprise_execution_clearance
  FOR EACH ROW WHEN (OLD.executed_at IS NULL AND NEW.executed_at IS NOT NULL AND NEW.previous_owner_id IS NULL)
  EXECUTE FUNCTION public.reserve_initial_owner();

INSERT INTO public.enterprise_owner_activation(workspace_id,enterprise_id,user_id,membership_id,reference)
  SELECT e.workspace_id,e.id,m.user_id,m.id,c.reference
  FROM public.enterprise_execution_clearance c JOIN public.admin_application_review r USING(reference)
  JOIN public.enterprise e ON e.workspace_id=c.workspace_id AND e.owner_membership_id=c.owner_id
  JOIN public.membership m ON m.workspace_id=e.workspace_id AND m.id=c.owner_id
  JOIN public.users u ON u.id=m.user_id
  WHERE c.executed_at IS NOT NULL AND c.previous_owner_id IS NULL AND c.revoked_at IS NULL
    AND r.kind='initial' AND r.stage='approved' AND r.version=c.review_version+1 AND r.evidence=c.approved_evidence
    AND u.xmin=c.xmin AND m.xmin=c.xmin AND e.xmin=c.xmin
    AND e.verification_status='verified' AND m.role='admin' AND m.status='pending_activation'
    AND u.status='pending_activation' AND u.password_hash IS NULL;

-- A replacement mailbox cannot claim the previous owner's pending employment.
CREATE FUNCTION public.revoke_initial_owner_email() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.enterprise_owner_activation SET revoked_at=clock_timestamp(),
    code_hash=NULL,ticket_hash=NULL,expires_at=NULL,binding=NULL,attempt=NULL
    WHERE user_id=NEW.id AND activated_at IS NULL AND revoked_at IS NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER revoke_initial_owner_email AFTER UPDATE OF email ON public.users
  FOR EACH ROW WHEN (NEW.email IS DISTINCT FROM OLD.email) EXECUTE FUNCTION public.revoke_initial_owner_email();

-- Neither a status restoration nor registry backfill constitutes service release.
CREATE FUNCTION public.keep_owner_registry_closed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF EXISTS (SELECT FROM public.enterprise_owner_activation WHERE workspace_id=NEW.workspace_id) THEN
    NEW.enabled := false;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER keep_owner_registry_closed BEFORE INSERT OR UPDATE OF enabled ON public.workspace_registry
  FOR EACH ROW WHEN (NEW.enabled) EXECUTE FUNCTION public.keep_owner_registry_closed();

-- Each call is one statement/transaction. Compare purpose-separated keyed
-- digests, never return account data, credentials, or membership identifiers.
CREATE FUNCTION public.app_owner_activation_step(
  address text, operation text, proof text, replacement text, delivery_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  ws uuid;
  entry public.enterprise_owner_activation%ROWTYPE;
  revision text;
  event_name text;
BEGIN
  IF session_user <> 'gain_saas_app' THEN RETURN false; END IF;
  SELECT a.workspace_id INTO ws FROM public.enterprise_owner_activation a
    JOIN public.users u ON u.id=a.user_id WHERE u.email=address AND a.activated_at IS NULL AND a.revoked_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;

  IF operation='complete' THEN
    PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(ws::text));
  PERFORM set_config('app.current_workspace_id',ws::text,true);
  SELECT concat_ws('/',u.xmin,m.xmin,e.xmin,w.xmin,c.xmin,r.xmin) INTO revision
    FROM public.enterprise_owner_activation a
    JOIN public.users u ON u.id=a.user_id
    JOIN public.membership m ON m.id=a.membership_id AND m.user_id=u.id AND m.workspace_id=ws
    JOIN public.workspace w ON w.id=ws
    JOIN public.enterprise e ON e.id=a.enterprise_id AND e.workspace_id=ws AND e.owner_membership_id=m.id
    JOIN public.enterprise_execution_clearance c ON c.reference=a.reference AND c.workspace_id=ws AND c.owner_id=m.id
    JOIN public.admin_application_review r ON r.reference=a.reference
    WHERE a.workspace_id=ws AND u.email=address AND u.status='pending_activation' AND u.password_hash IS NULL
      AND m.status='pending_activation' AND m.role='admin' AND w.status='ACTIVE' AND e.verification_status='verified'
      AND c.previous_owner_id IS NULL AND c.executed_at IS NOT NULL AND c.revoked_at IS NULL
      AND r.kind='initial' AND r.stage='approved' AND r.version=c.review_version+1 AND r.evidence=c.approved_evidence
      AND NOT EXISTS (SELECT FROM public.admin_application_review d WHERE d.stage='disputed'
        AND (d.subject_key=r.subject_key OR d.target_workspace_id=ws))
      AND NOT EXISTS (SELECT FROM public.membership other WHERE other.user_id=u.id AND other.id<>m.id
        AND other.status NOT IN ('departed','left','removed','cancelled'))
      AND NOT EXISTS (SELECT FROM public.users other WHERE lower(btrim(other.email))=address AND other.id<>u.id)
    FOR UPDATE OF u,m FOR SHARE OF e,w;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO entry FROM public.enterprise_owner_activation
    WHERE workspace_id=ws AND revoked_at IS NULL AND activated_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;

  IF operation='request' AND delivery_id IS NOT NULL THEN
    UPDATE public.enterprise_owner_activation SET attempt=delivery_id,binding=revision,
      code_hash=NULL,ticket_hash=NULL,verified_at=NULL,expires_at=clock_timestamp()+interval '10 minutes'
      WHERE workspace_id=ws;
    event_name := 'activation_requested';
  ELSIF operation='delivery_failed' AND entry.attempt=delivery_id THEN
    UPDATE public.enterprise_owner_activation SET code_hash=NULL,ticket_hash=NULL,expires_at=NULL,attempt=NULL,binding=NULL
      WHERE workspace_id=ws;
    event_name := 'activation_delivery_failed';
  ELSIF entry.binding IS DISTINCT FROM revision OR entry.expires_at IS NULL OR entry.expires_at<=clock_timestamp() THEN
    RETURN false;
  ELSIF operation='delivered' AND entry.attempt=delivery_id AND replacement IS NOT NULL
      AND entry.code_hash IS NULL AND entry.ticket_hash IS NULL THEN
    UPDATE public.enterprise_owner_activation SET code_hash=replacement WHERE workspace_id=ws;
    RETURN true;
  ELSIF operation='verify' AND entry.code_hash=proof AND replacement IS NOT NULL THEN
    UPDATE public.enterprise_owner_activation SET code_hash=NULL,ticket_hash=replacement,
      verified_at=clock_timestamp(),expires_at=clock_timestamp()+interval '10 minutes' WHERE workspace_id=ws;
    event_name := 'email_verified';
  ELSIF operation='check' AND entry.ticket_hash=proof THEN
    RETURN true;
  ELSIF operation='complete' AND entry.ticket_hash=proof AND entry.verified_at IS NOT NULL
      AND replacement LIKE '$argon2id$%' THEN
    UPDATE public.users SET password_hash=replacement,status='active',updated_at=clock_timestamp()
      WHERE id=entry.user_id AND status='pending_activation' AND password_hash IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'OWNER_ACCOUNT_CHANGED'; END IF;
    UPDATE public.membership SET status='active' WHERE id=entry.membership_id AND status='pending_activation';
    IF NOT FOUND OR NOT public.app_can_login_workspace(entry.user_id,ws) THEN RAISE EXCEPTION 'OWNER_EMPLOYMENT_CHANGED'; END IF;
    UPDATE public.enterprise_owner_activation SET activated_at=clock_timestamp(),code_hash=NULL,ticket_hash=NULL,
      expires_at=NULL,attempt=NULL,binding=NULL WHERE workspace_id=ws;
    event_name := 'activated';
  ELSE RETURN false;
  END IF;
  INSERT INTO public.audit_log(id,realm,actor_id,workspace_id,action,target)
    VALUES(gen_random_uuid(),'service',entry.user_id::text,ws,'enterprise.owner.'||event_name,entry.membership_id::text);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.reserve_initial_owner(),public.revoke_initial_owner_email(),
  public.keep_owner_registry_closed(),public.app_owner_activation_step(text,text,text,text,uuid)
  FROM PUBLIC,gain_saas_app;
GRANT EXECUTE ON FUNCTION public.app_owner_activation_step(text,text,text,text,uuid) TO gain_saas_app;
COMMIT;
