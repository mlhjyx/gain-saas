BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- The same helper owner must be able to see conflicting employments as well
-- as reviews and executed clearances, even outside a tenant session.
DO $$
BEGIN
  IF current_user IN ('gain_saas_app','gain_saas_admin')
     OR session_user IN ('gain_saas_app','gain_saas_admin')
     OR EXISTS (
       SELECT FROM (VALUES
         ('membership','membership_definer_helper_select'),
         ('admin_application_review','review_definer'),
         ('enterprise_execution_clearance','execution_owner')
       ) required(rel,policy)
       WHERE NOT EXISTS (
         SELECT FROM pg_catalog.pg_policies p
         WHERE p.schemaname='public' AND p.tablename=required.rel
           AND p.policyname=required.policy AND current_user=ANY(p.roles)
           AND p.cmd IN ('ALL','SELECT') AND p.permissive='PERMISSIVE' AND p.qual='true'
       )
     ) OR EXISTS (
       SELECT FROM (VALUES
         ('membership','SELECT'), ('membership','REFERENCES'), ('membership','TRIGGER'),
         ('users','SELECT'), ('users','TRIGGER'), ('workspace','SELECT'), ('workspace','TRIGGER'),
         ('enterprise','SELECT'), ('enterprise','REFERENCES'), ('enterprise','TRIGGER'),
         ('admin_application_review','SELECT'), ('admin_application_review','TRIGGER'),
         ('enterprise_execution_clearance','SELECT'),
         ('workspace_employee_policy','TRIGGER'), ('enterprise_owner_activation','TRIGGER'),
         ('enterprise_owner_activation','SELECT'),
         ('employee_activation','TRIGGER')
       ) required(rel,priv)
       WHERE NOT has_table_privilege('public.' || required.rel,required.priv)
     ) OR EXISTS (
       -- FOR SHARE also requires UPDATE on at least one column of each table.
       SELECT FROM unnest(ARRAY['membership','users','workspace']) rel
       WHERE NOT has_any_column_privilege('public.' || rel,'UPDATE')
     ) OR NOT has_schema_privilege('public','CREATE')
     OR NOT has_function_privilege('public.app_employee_undisputed()', 'EXECUTE')
     OR NOT has_function_privilege('public.app_employee_authority()', 'EXECUTE')
     OR NOT has_function_privilege('public.app_can_login_workspace(uuid,uuid)', 'EXECUTE')
  THEN RAISE EXCEPTION 'EMPLOYEE_CUSTOMER_ACCESS_REQUIRES_HELPER_OWNER'; END IF;
END $$;

-- No legacy backfill. The two RESTRICT keys deliberately keep every grant,
-- including retired decisions, inside the enterprise identity purge barrier.
CREATE TABLE public.employee_customer_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  position text NOT NULL CHECK (position IN ('owner','admin','supervisor','sales')),
  action text NOT NULL CHECK (action IN ('customer.read','delivery.read','contact.read')),
  scope text NOT NULL CHECK (scope IN ('self','enterprise')),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  decision_ref text NOT NULL CHECK (decision_ref ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$'),
  CONSTRAINT customer_access_enterprise FOREIGN KEY (workspace_id)
    REFERENCES public.enterprise(workspace_id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT customer_access_appointment FOREIGN KEY (workspace_id,membership_id)
    REFERENCES public.membership(workspace_id,id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT customer_access_ceiling CHECK (scope='self' OR
    (position IN ('owner','admin') AND action<>'contact.read')),
  CONSTRAINT customer_access_lifetime CHECK (
    isfinite(issued_at) AND isfinite(expires_at) AND expires_at>issued_at
    AND (revoked_at IS NULL OR (isfinite(revoked_at) AND revoked_at>=issued_at)))
);
CREATE UNIQUE INDEX employee_customer_access_current
  ON public.employee_customer_access(workspace_id,membership_id,action) WHERE revoked_at IS NULL;
CREATE INDEX employee_customer_access_history ON public.employee_customer_access(workspace_id,membership_id);
ALTER TABLE public.employee_customer_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.employee_customer_access FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.employee_customer_access FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE POLICY customer_access_owner ON public.employee_customer_access TO CURRENT_USER USING(true) WITH CHECK(true);
CREATE POLICY customer_access_read ON public.employee_customer_access FOR SELECT TO gain_saas_app
  USING(workspace_id=public.current_workspace_id());
GRANT SELECT ON public.employee_customer_access TO gain_saas_app;

-- Only a fresh decision can grant rights. No business or management API can
-- insert grants. Serialize the issuer with review, assignment and second jobs.
CREATE FUNCTION public.guard_employee_customer_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE
  actor uuid;
  prior_scope text := current_setting('app.current_workspace_id',true);
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'CUSTOMER_ACCESS_HISTORY_IMMUTABLE'; END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
       OR (to_jsonb(NEW)-'revoked_at') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at') THEN
      RAISE EXCEPTION 'CUSTOMER_ACCESS_HISTORY_IMMUTABLE';
    END IF;
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.revoked_at IS NOT NULL OR current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'CUSTOMER_ACCESS_GRANT_INVALID';
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'));
  PERFORM pg_advisory_xact_lock(hashtext('workspace-membership'),hashtext(NEW.workspace_id::text));
  PERFORM set_config('app.current_workspace_id',NEW.workspace_id::text,true);
  SELECT m.user_id INTO actor
    FROM public.membership m JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.workspace_id=NEW.workspace_id AND m.id=NEW.membership_id
      AND m.status='active' AND u.status='active' AND w.status='ACTIVE'
      AND w.onboarding_completed_at IS NOT NULL
    FOR SHARE OF m,u,w;
  IF NOT FOUND THEN RAISE EXCEPTION 'CUSTOMER_ACCESS_MEMBER_REQUIRED'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('employee-customer-user'), hashtext(actor::text));
  IF public.app_can_login_workspace(actor,NEW.workspace_id) IS NOT TRUE
      OR public.app_employee_undisputed() IS NOT TRUE OR NOT EXISTS (
        -- Original execution establishes the subject, even if ownership has
        -- since transferred. Never compare the old owner to today's owner.
        SELECT FROM public.enterprise_owner_activation first_owner
        JOIN public.enterprise_execution_clearance c
          ON c.reference=first_owner.reference AND c.workspace_id=first_owner.workspace_id
        JOIN public.admin_application_review r ON r.reference=c.reference
        WHERE c.workspace_id=NEW.workspace_id AND c.executed_at IS NOT NULL AND c.revoked_at IS NULL
          AND c.previous_owner_id IS NULL AND c.owner_id=first_owner.membership_id
          AND r.stage='approved' AND btrim(r.subject_key)<>''
      ) OR NOT EXISTS (
        SELECT FROM public.app_employee_authority() a
        JOIN public.membership m ON m.workspace_id=NEW.workspace_id AND m.id=NEW.membership_id
        WHERE a.owner_id IS NOT NULL
          AND a.seat_limit >= (SELECT count(*) FROM public.membership other
            WHERE other.workspace_id=NEW.workspace_id AND other.status NOT IN ('left','removed','departed','cancelled'))
          AND NEW.position=CASE WHEN a.owner_id=m.id THEN 'owner' ELSE m.position END
          AND ((m.role='admin' AND NEW.position IN ('owner','admin'))
            OR (m.role='member' AND NEW.position IN ('supervisor','sales')))
      ) THEN RAISE EXCEPTION 'CUSTOMER_ACCESS_GRANT_INVALID'; END IF;
  PERFORM set_config('app.current_workspace_id',coalesce(prior_scope,''),true);
  NEW.issued_at := clock_timestamp();
  RETURN NEW;
END $$;

-- Do not depend on the triggering session's workspace. In particular an
-- intake review can address only a registration key, without a tenant ID.
CREATE FUNCTION public.retire_employee_customer_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME='admin_application_review' THEN
    IF NEW.stage='disputed' THEN
      UPDATE public.employee_customer_access g SET revoked_at=clock_timestamp()
        WHERE g.revoked_at IS NULL AND (g.workspace_id=NEW.target_workspace_id OR EXISTS (
          SELECT FROM public.enterprise_execution_clearance c
          JOIN public.admin_application_review r ON r.reference=c.reference
          WHERE c.workspace_id=g.workspace_id AND c.executed_at IS NOT NULL
            AND btrim(NEW.subject_key)<>'' AND r.subject_key=NEW.subject_key
        ));
    END IF;
  ELSIF TG_TABLE_NAME='users' THEN
    -- The existing continuity timestamp already bars an old decision.
    -- Retire its row as well so a new, explicit grant can be recorded.
    IF OLD.personal_authority_after IS DISTINCT FROM NEW.personal_authority_after THEN
      UPDATE public.employee_customer_access g SET revoked_at=clock_timestamp()
        FROM public.membership m WHERE m.user_id=OLD.id
          AND g.workspace_id=m.workspace_id AND g.membership_id=m.id AND g.revoked_at IS NULL;
    END IF;
  ELSIF TG_TABLE_NAME='membership' THEN
    IF TG_OP='UPDATE' AND (OLD.status,OLD.user_id,OLD.role,OLD.position,OLD.workspace_id)
        IS DISTINCT FROM (NEW.status,NEW.user_id,NEW.role,NEW.position,NEW.workspace_id) THEN
      UPDATE public.employee_customer_access SET revoked_at=clock_timestamp()
        WHERE workspace_id=OLD.workspace_id AND membership_id=OLD.id AND revoked_at IS NULL;
    END IF;
    IF NEW.status NOT IN ('left','removed','departed','cancelled') THEN
      PERFORM pg_advisory_xact_lock(hashtext('employee-customer-user'), hashtext(NEW.user_id::text));
      UPDATE public.employee_customer_access g SET revoked_at=clock_timestamp()
        FROM public.membership m WHERE m.user_id=NEW.user_id AND m.id<>NEW.id
          AND g.workspace_id=m.workspace_id AND g.membership_id=m.id AND g.revoked_at IS NULL;
    END IF;
  ELSIF TG_TABLE_NAME='employee_activation' THEN
    IF TG_OP='DELETE' OR (OLD.user_id,OLD.membership_id,OLD.workspace_id,OLD.activated_at,OLD.revoked_at)
        IS DISTINCT FROM (NEW.user_id,NEW.membership_id,NEW.workspace_id,NEW.activated_at,NEW.revoked_at) THEN
      UPDATE public.employee_customer_access SET revoked_at=clock_timestamp()
        WHERE workspace_id=OLD.workspace_id AND membership_id=OLD.membership_id AND revoked_at IS NULL;
    END IF;
  ELSE
    IF TG_TABLE_NAME='workspace' THEN
      IF (OLD.onboarding_completed_at,OLD.personal_authority_after)
        IS DISTINCT FROM (NEW.onboarding_completed_at,NEW.personal_authority_after) THEN
        UPDATE public.employee_customer_access SET revoked_at=clock_timestamp()
          WHERE workspace_id=OLD.id AND revoked_at IS NULL;
      END IF;
      RETURN NULL;
    ELSIF TG_TABLE_NAME='enterprise' THEN
      IF (OLD.verification_status,OLD.owner_membership_id,OLD.registration_region,OLD.registration_number)
          IS NOT DISTINCT FROM (NEW.verification_status,NEW.owner_membership_id,NEW.registration_region,NEW.registration_number)
        THEN RETURN NEW; END IF;
    ELSIF TG_TABLE_NAME='enterprise_owner_activation' AND TG_OP='UPDATE' THEN
      IF (OLD.enterprise_id,OLD.workspace_id,OLD.membership_id,OLD.user_id,OLD.reference,OLD.activated_at,OLD.revoked_at)
          IS NOT DISTINCT FROM (NEW.enterprise_id,NEW.workspace_id,NEW.membership_id,NEW.user_id,NEW.reference,NEW.activated_at,NEW.revoked_at)
        THEN RETURN NEW; END IF;
    ELSIF TG_TABLE_NAME='workspace_employee_policy' AND TG_OP='UPDATE' THEN
      IF (OLD.workspace_id,OLD.seat_limit) IS NOT DISTINCT FROM (NEW.workspace_id,NEW.seat_limit)
        THEN RETURN NEW; END IF;
    END IF;
    UPDATE public.employee_customer_access SET revoked_at=clock_timestamp()
      WHERE workspace_id=OLD.workspace_id AND revoked_at IS NULL;
  END IF;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.guard_employee_customer_access(),public.retire_employee_customer_access()
  FROM PUBLIC,gain_saas_app,gain_saas_admin;
CREATE TRIGGER protect_customer_access BEFORE INSERT OR UPDATE OR DELETE ON public.employee_customer_access
  FOR EACH ROW EXECUTE FUNCTION public.guard_employee_customer_access();
CREATE TRIGGER retire_customer_dispute AFTER INSERT OR UPDATE ON public.admin_application_review
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_customer_access();
CREATE TRIGGER retire_customer_appointment AFTER INSERT OR UPDATE ON public.membership
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_customer_access();
CREATE TRIGGER retire_customer_account AFTER UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_customer_access();
CREATE TRIGGER retire_customer_onboarding AFTER UPDATE ON public.workspace
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_customer_access();
CREATE TRIGGER retire_customer_enterprise AFTER UPDATE ON public.enterprise
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_customer_access();
CREATE TRIGGER retire_customer_owner_activation AFTER UPDATE OR DELETE ON public.enterprise_owner_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_customer_access();
CREATE TRIGGER retire_customer_employee_activation AFTER UPDATE OR DELETE ON public.employee_activation
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_customer_access();
CREATE TRIGGER retire_customer_policy AFTER UPDATE OR DELETE ON public.workspace_employee_policy
  FOR EACH ROW EXECUTE FUNCTION public.retire_employee_customer_access();
COMMIT;
