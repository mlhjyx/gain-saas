BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF current_user IN ('gain_saas_app','gain_saas_admin') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='membership'
      AND policyname='membership_definer_helper_select' AND current_user=ANY(roles)
  ) THEN RAISE EXCEPTION 'EMPLOYEE_ACTIVATION_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

-- Use the same request namespace for all employee actions. Existing receipts
-- remain immutable and historical pauses have no self-service resume grant.
ALTER TABLE public.employee_operation
  DROP CONSTRAINT employee_operation_action_check,
  ADD CONSTRAINT employee_operation_action_check CHECK (
    action IN ('create','cancel','resend') OR (action IN ('pause','resume') AND notification='none')
  ) NOT VALID;
ALTER TABLE public.membership ADD COLUMN pause_request_id uuid;

-- The caller holds the membership lock. Only a real, activated employee of
-- the current company can have a resumable pause. Expose no other company.
CREATE FUNCTION public.app_employee_can_resume(target uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
  SELECT EXISTS (
    SELECT FROM public.membership m
    JOIN public.employee_activation a ON a.workspace_id=m.workspace_id AND a.membership_id=m.id AND a.user_id=m.user_id
    JOIN public.employee_operation p ON p.workspace_id=m.workspace_id AND p.membership_id=m.id
      AND p.request_id=m.pause_request_id AND p.action='pause'
    WHERE m.workspace_id=public.current_workspace_id() AND m.id=target AND m.status='paused'
      AND a.activated_at IS NOT NULL AND a.revoked_at IS NULL
      AND NOT EXISTS (SELECT FROM public.membership other WHERE other.user_id=m.user_id AND other.id<>m.id
        AND other.status NOT IN ('left','removed','departed','cancelled'))
  )
$$;
REVOKE ALL ON FUNCTION public.app_employee_can_resume(uuid) FROM PUBLIC,gain_saas_admin;
GRANT EXECUTE ON FUNCTION public.app_employee_can_resume(uuid) TO gain_saas_app;

-- Same function and grants as employee_activation. Recheck the issuer's
-- login state directly on the locked row as well as resolving employment.
CREATE OR REPLACE FUNCTION public.app_employee_activation_step(
  address text, operation text, proof text, replacement text, delivery_id uuid
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  ws uuid;
  mid uuid;
  uid uuid;
  opening uuid;
  owner_id uuid;
  allowed_seats integer;
  revision text;
  entry public.employee_activation%ROWTYPE;
  event_name text;
BEGIN
  IF session_user <> 'gain_saas_app' THEN RETURN false; END IF;
  SELECT m.workspace_id,m.id,u.id INTO ws,mid,uid
    FROM public.users u JOIN public.membership m ON m.user_id=u.id
    WHERE u.email=address AND u.status='pending_activation' AND m.status='pending_activation'
      AND m.position IS NOT NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(ws::text));
  PERFORM set_config('app.current_workspace_id',ws::text,true);
  SELECT a.owner_id,a.seat_limit INTO owner_id,allowed_seats FROM public.app_employee_authority() a;
  IF NOT FOUND OR allowed_seats IS NULL OR mid=owner_id OR NOT public.app_pending_employee_is_unique(mid)
    OR (SELECT count(*) FROM public.membership WHERE workspace_id=ws
        AND status NOT IN ('left','removed','departed','cancelled'))>allowed_seats
    THEN RETURN false; END IF;

  -- Match the original canonical JSON array in EmployeesController.creationHash.
  -- Quote each element independently so embedded spaces, quotes and Unicode
  -- in employee names are preserved without JSON array separator whitespace.
  SELECT o.request_id,concat_ws('/',u.xmin,m.xmin,w.xmin,p.xmin,e.xmin,g.xmin,gu.xmin,o.request_id)
    INTO opening,revision
    FROM public.membership m JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    JOIN public.workspace_employee_policy p ON p.workspace_id=w.id
    JOIN public.enterprise e ON e.workspace_id=w.id
    JOIN public.employee_operation o ON o.workspace_id=w.id AND o.membership_id=m.id AND o.action='create'
    JOIN public.membership g ON g.id=o.actor_id AND g.workspace_id=w.id
    JOIN public.users gu ON gu.id=g.user_id
    WHERE w.id=ws AND w.status='ACTIVE' AND u.id=uid AND m.id=mid
      AND m.status='pending_activation' AND u.status='pending_activation' AND u.password_hash IS NULL
      AND u.email=address AND m.employee_name IS NOT NULL AND m.position IN ('admin','supervisor','sales')
      AND m.role=CASE WHEN m.position='admin' THEN 'admin' ELSE 'member' END
      AND g.role='admin' AND g.status='active' AND gu.status='active' AND btrim(gu.password_hash)<>''
      AND public.app_can_login_workspace(gu.id,ws)
      AND (g.id=owner_id OR (g.position='admin' AND m.position<>'admin'))
      AND NOT EXISTS (SELECT FROM public.users other WHERE lower(btrim(other.email))=address AND other.id<>uid)
      AND NOT EXISTS (SELECT FROM public.employee_operation other WHERE other.workspace_id=ws AND other.membership_id=mid
        AND (other.action='cancel' OR (other.action='create' AND other.request_id<>o.request_id)))
      AND o.fingerprint=encode(sha256(convert_to(
        '['||concat_ws(',',to_json(ws),to_json(gu.id),'"create"',to_json(o.request_id),
          to_json(m.employee_name),to_json(address),to_json(m.position))||']','UTF8')),'hex')
    FOR UPDATE OF m,u FOR SHARE OF w,g,gu;
  IF NOT FOUND THEN RETURN false; END IF;

  IF operation='request' AND delivery_id IS NOT NULL THEN
    INSERT INTO public.employee_activation AS current_attempt
        (workspace_id,membership_id,user_id,request_id,attempt,binding,expires_at)
      VALUES(ws,mid,uid,opening,delivery_id,revision,clock_timestamp()+interval '10 minutes')
      ON CONFLICT (workspace_id,membership_id) DO UPDATE SET attempt=delivery_id,binding=revision,
        expires_at=excluded.expires_at,code_hash=NULL,ticket_hash=NULL,failures=0,verified_at=NULL
      WHERE current_attempt.revoked_at IS NULL AND current_attempt.activated_at IS NULL
        AND current_attempt.user_id=uid AND current_attempt.request_id=opening;
    IF NOT FOUND THEN RETURN false; END IF;
    event_name := 'activation_requested';
  ELSE
    SELECT * INTO entry FROM public.employee_activation
      WHERE membership_id=mid AND user_id=uid AND workspace_id=ws AND request_id=opening
        AND activated_at IS NULL AND revoked_at IS NULL FOR UPDATE;
    IF NOT FOUND OR entry.binding IS DISTINCT FROM revision OR entry.expires_at IS NULL
      OR entry.expires_at<=clock_timestamp() THEN RETURN false; END IF;

    IF operation='delivery_failed' AND entry.attempt=delivery_id THEN
      UPDATE public.employee_activation SET code_hash=NULL,ticket_hash=NULL,attempt=NULL,expires_at=NULL,binding=NULL
        WHERE workspace_id=ws AND membership_id=mid;
      event_name := 'activation_delivery_failed';
    ELSIF operation='delivered' AND entry.attempt=delivery_id AND replacement IS NOT NULL
      AND entry.code_hash IS NULL AND entry.ticket_hash IS NULL THEN
      UPDATE public.employee_activation SET code_hash=replacement WHERE workspace_id=ws AND membership_id=mid;
      RETURN true;
    ELSIF operation='verify' AND entry.code_hash IS NOT NULL AND replacement IS NOT NULL THEN
      IF entry.code_hash IS DISTINCT FROM proof THEN
        UPDATE public.employee_activation SET failures=failures+1,
          code_hash=CASE WHEN failures<4 THEN code_hash END,
          expires_at=CASE WHEN failures<4 THEN expires_at END WHERE workspace_id=ws AND membership_id=mid;
        RETURN false;
      END IF;
      UPDATE public.employee_activation SET code_hash=NULL,ticket_hash=replacement,verified_at=clock_timestamp(),
        expires_at=clock_timestamp()+interval '10 minutes' WHERE workspace_id=ws AND membership_id=mid;
      event_name := 'email_verified';
    ELSIF operation='check' AND entry.ticket_hash=proof THEN
      RETURN true;
    ELSIF operation='complete' AND entry.ticket_hash=proof AND entry.verified_at IS NOT NULL
      AND replacement LIKE '$argon2id$%' THEN
      UPDATE public.users SET status='active',password_hash=replacement,updated_at=clock_timestamp() AT TIME ZONE 'UTC'
        WHERE id=uid AND status='pending_activation' AND password_hash IS NULL;
      IF NOT FOUND THEN RAISE EXCEPTION 'EMPLOYEE_ACCOUNT_CHANGED'; END IF;
      UPDATE public.membership SET status='active' WHERE id=mid AND status='pending_activation';
      IF NOT FOUND OR NOT public.app_can_login_workspace(uid,ws) THEN RAISE EXCEPTION 'EMPLOYEE_CHANGED'; END IF;
      UPDATE public.employee_activation SET activated_at=clock_timestamp(),attempt=NULL,binding=NULL,
        expires_at=NULL,code_hash=NULL,ticket_hash=NULL WHERE workspace_id=ws AND membership_id=mid;
      event_name := 'activated';
    ELSE RETURN false;
    END IF;
  END IF;
  INSERT INTO public.audit_log(id,realm,actor_id,workspace_id,action,target)
    VALUES(gen_random_uuid(),'service',uid::text,ws,'enterprise.employee.'||event_name,mid::text);
  RETURN true;
END $$;
COMMIT;
