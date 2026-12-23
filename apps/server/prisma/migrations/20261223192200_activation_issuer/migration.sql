BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_policies WHERE schemaname='public' AND tablename='membership'
    AND policyname='membership_definer_helper_select' AND current_user=ANY(roles))
    THEN RAISE EXCEPTION 'ACTIVATION_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

CREATE OR REPLACE FUNCTION public.freeze_employee_dispute() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  UPDATE public.employee_activation a SET attempt=NULL,binding=NULL,code_hash=NULL,ticket_hash=NULL,expires_at=NULL
    WHERE a.expires_at IS NOT NULL AND (a.workspace_id=NEW.target_workspace_id OR EXISTS (
      SELECT FROM public.enterprise_owner_activation first_owner
      JOIN public.admin_application_review r ON r.reference=first_owner.reference
      WHERE first_owner.workspace_id=a.workspace_id AND r.subject_key=NEW.subject_key
    ));
  -- The owner and employee proofs must both expire when the subject freezes.
  UPDATE public.enterprise_owner_activation a SET attempt=NULL,binding=NULL,code_hash=NULL,ticket_hash=NULL,expires_at=NULL
    FROM public.admin_application_review r
    WHERE a.reference=r.reference AND a.expires_at IS NOT NULL
      AND (a.workspace_id=NEW.target_workspace_id OR r.subject_key=NEW.subject_key);
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.freeze_employee_conflict() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  issuer record;
  prior_scope text := current_setting('app.current_workspace_id',true);
BEGIN
  UPDATE public.employee_activation SET attempt=NULL,binding=NULL,code_hash=NULL,ticket_hash=NULL,expires_at=NULL
    WHERE user_id=NEW.user_id AND membership_id<>NEW.id AND expires_at IS NOT NULL;
  UPDATE public.enterprise_owner_activation SET attempt=NULL,binding=NULL,code_hash=NULL,ticket_hash=NULL,expires_at=NULL
    WHERE user_id=NEW.user_id AND membership_id<>NEW.id AND expires_at IS NOT NULL;

  -- A second employment also invalidates pending proofs issued under the
  -- first employment's authority. Read each receipt under its own RLS scope.
  FOR issuer IN
    SELECT id,workspace_id FROM public.membership
      WHERE user_id=NEW.user_id AND id<>NEW.id AND status='active' AND role='admin'
  LOOP
    PERFORM set_config('app.current_workspace_id',issuer.workspace_id::text,true);
    UPDATE public.employee_activation a SET attempt=NULL,binding=NULL,code_hash=NULL,ticket_hash=NULL,expires_at=NULL
      FROM public.employee_operation o
      WHERE a.workspace_id=issuer.workspace_id AND a.expires_at IS NOT NULL
        AND o.workspace_id=a.workspace_id AND o.actor_id=issuer.id AND o.action='create'
        AND o.membership_id=a.membership_id AND o.request_id=a.request_id;
    PERFORM set_config('app.current_workspace_id',COALESCE(prior_scope,''),true);
  END LOOP;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.freeze_employee_dispute(),public.freeze_employee_conflict()
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
COMMIT;
