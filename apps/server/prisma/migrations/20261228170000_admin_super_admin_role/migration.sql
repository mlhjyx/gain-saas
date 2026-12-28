BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $$ BEGIN
  IF current_user IN ('gain_saas_admin', 'gain_saas_app') OR NOT EXISTS (
    SELECT FROM pg_catalog.pg_policies WHERE schemaname = 'public' AND tablename = 'membership'
      AND policyname = 'membership_definer_helper_select' AND current_user = ANY(roles)
  ) THEN RAISE EXCEPTION 'ADMIN_ROLE_MIGRATION_REQUIRES_LOGIN_HELPER_OWNER'; END IF;
END $$;

-- Add explicit super_admin role without upgrading any existing support/operator/reviewer/finance grants.
ALTER TABLE public.admin_workspace_grant
  DROP CONSTRAINT admin_workspace_grant_role_check,
  ADD CONSTRAINT admin_workspace_grant_role_check
    CHECK (role IN ('super_admin', 'support', 'operator', 'reviewer', 'finance')) NOT VALID;

CREATE OR REPLACE FUNCTION public.admin_support_scope()
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT g.workspace_id
    FROM public.admin_workspace_grant g
    JOIN public.admin_identity i ON i.ops_user_id = g.ops_user_id
    JOIN public.ops_user u ON u.id = g.ops_user_id
    JOIN public.workspace w ON w.id = g.workspace_id
   WHERE session_user = 'gain_saas_admin' AND g.workspace_id = public.current_workspace_id()
     AND g.ops_user_id = NULLIF(current_setting('app.current_admin_user_id', true), '')::uuid
     AND g.role IN ('super_admin', 'support', 'operator', 'reviewer') AND g.revoked_at IS NULL
     AND g.expires_at > statement_timestamp() AND i.revoked_at IS NULL
     AND u.status = 'active' AND w.status = 'ACTIVE'
$$;

CREATE OR REPLACE FUNCTION public.admin_support_owners()
RETURNS TABLE (id uuid, label text, "expiresAt" timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT u.id, left(u.email, 1) || '*** · ' || left(u.id::text, 8), g.expires_at
    FROM public.admin_workspace_grant g
    JOIN public.admin_identity i ON i.ops_user_id = g.ops_user_id
    JOIN public.ops_user u ON u.id = i.ops_user_id
   WHERE g.workspace_id = public.admin_support_scope()
     AND g.role IN ('super_admin', 'support', 'operator', 'reviewer')
     AND g.revoked_at IS NULL AND i.revoked_at IS NULL AND u.status = 'active'
     AND g.expires_at > statement_timestamp()
   ORDER BY u.id
$$;

CREATE OR REPLACE FUNCTION public.admin_directory_people(q text, w uuid)
RETURNS TABLE ("workspaceId" uuid, "userId" uuid, "membershipId" uuid, email text,
               role text, status text, "accountStatus" text, ambiguous boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH visible AS (
    SELECT m.*, count(*) FILTER (WHERE m.status='active') OVER (PARTITION BY m.user_id) AS active_count
      FROM public.admin_locked_grants(nullif(current_setting('app.current_admin_user_id', true), '')::uuid) g
      JOIN public.membership m ON m.workspace_id = g.workspace_id
     WHERE session_user = 'gain_saas_admin' AND g.role IN ('super_admin','support','operator','reviewer')
  )
  SELECT m.workspace_id, u.id, m.id,
         left(u.email, 1) || '***@' || left(split_part(u.email, '@', 2), 1) || '***',
         m.role, m.status, u.status, m.active_count > 1
    FROM visible m JOIN public.users u ON u.id = m.user_id
   WHERE (w IS NULL OR w = m.workspace_id)
     AND (q = '' OR lower(u.email) = lower(q) OR u.id::text = lower(q) OR m.id::text = lower(q))
$$;

CREATE OR REPLACE FUNCTION public.admin_directory_companies(w uuid)
RETURNS TABLE ("workspaceId" uuid, "companyId" uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.id, s.onboarding_company_id
    FROM public.admin_locked_grants(nullif(current_setting('app.current_admin_user_id', true), '')::uuid) g
    JOIN public.workspace s ON s.id = g.workspace_id
   WHERE session_user = 'gain_saas_admin' AND g.role IN ('super_admin','support','operator','reviewer')
     AND (w IS NULL OR w = g.workspace_id) AND s.onboarding_company_id IS NOT NULL
$$;

CREATE OR REPLACE FUNCTION public.admin_acquisition_read(w uuid, q uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE result jsonb;
BEGIN
  IF session_user <> 'gain_saas_admin' OR w IS DISTINCT FROM public.current_workspace_id()
    OR NOT EXISTS (
      SELECT 1 FROM public.admin_workspace_grant g
      JOIN public.admin_identity a ON a.ops_user_id = g.ops_user_id AND a.revoked_at IS NULL
      JOIN public.ops_user o ON o.id = a.ops_user_id AND o.status = 'active'
      JOIN public.workspace s ON s.id = g.workspace_id AND s.status = 'ACTIVE'
      WHERE g.workspace_id = w AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
        AND g.ops_user_id = nullif(current_setting('app.current_admin_user_id',true),'')::uuid
        AND g.role IN ('super_admin','support','operator','reviewer')
    ) THEN
    RAISE EXCEPTION 'ADMIN_ACCESS_DENIED' USING ERRCODE='42501';
  END IF;

  WITH facts AS MATERIALIZED (
    SELECT DISTINCT ON (e.request_id, e.kind) e.*
    FROM public.admin_acquisition_evidence e
    WHERE e.workspace_id=w AND e.observed_at <= statement_timestamp()
      AND (NOT e.isolated OR current_setting('app.admin_acquisition_test', true)='on')
    ORDER BY e.request_id, e.kind, e.isolated, e.version DESC
  ), attempts AS (
    SELECT t.id AS task_id,r.id AS run_id,r.requested_by,r.plan_id,r.engine_run_id,r.attempt,
      r.started_at AT TIME ZONE 'UTC' AS started_at,r.finished_at AT TIME ZONE 'UTC' AS finished_at,
      CASE WHEN r.status IN ('DONE','PARTIAL','FAILED','CANCELLED','RUNNING','QUEUED','QUICK','DEEP','FINALIZING')
        THEN r.status ELSE 'UNKNOWN' END AS status,
      r.dispatch_state,r.dispatch_version,r.dispatch_next_check_at AT TIME ZONE 'UTC' AS next_check_at,
      CASE WHEN r.dispatch_error IN ('REQUIRED_SOURCE_UNAVAILABLE','SOURCE_SCOPE_UNPROVEN',
        'MANUFACTURER_NETWORK_NOT_AVAILABLE','BINDING_CONFLICT','FORBIDDEN','AUTH_REJECTED',
        'CONFIRMATION_STALE','PLAN_SCOPE_CHANGED','NO_APPROVED_CLAIMS') THEN r.dispatch_error END AS error_code,
      r.attempt_key, r.dispatch_snapshot#>>'{body,confirmationId}' AS confirmation_id,
      NULL::uuid AS preflight_id, r.created_at AT TIME ZONE 'UTC' AS sort_at
    FROM public.acquisition_task t JOIN public.task_run r ON r.task_id=t.id AND r.workspace_id=t.workspace_id
    WHERE t.workspace_id=w
    UNION ALL
    -- Rejections before task_run creation have no admission or invented engine id.
    SELECT t.id,NULL,f.requested_by,f.plan_id,NULL,NULL,NULL,NULL,'PREFLIGHT',
      NULL,NULL,NULL,NULL,NULL,NULL,f.request_id,max(f.observed_at)
    FROM facts f JOIN public.acquisition_task t ON t.id=f.task_id AND t.workspace_id=f.workspace_id
    WHERE f.task_run_id IS NULL
    GROUP BY t.id,f.requested_by,f.plan_id,f.request_id
    UNION ALL
    SELECT t.id,NULL,t.created_by,NULL,NULL,NULL,NULL,NULL,'NO_ATTEMPT',
      NULL,NULL,NULL,NULL,NULL,NULL,NULL,t.created_at AT TIME ZONE 'UTC'
    FROM public.acquisition_task t WHERE t.workspace_id=w
      AND NOT EXISTS (SELECT FROM public.task_run r WHERE r.workspace_id=w AND r.task_id=t.id)
      AND NOT EXISTS (SELECT FROM facts f WHERE f.task_id=t.id)
  ), page AS MATERIALIZED (
    SELECT a.*,m.id AS member_id,m.role = 'admin' AS member_admin,
      COALESCE(m.status='active' AND u.status='active', false) AS member_active
    FROM attempts a
    LEFT JOIN public.membership m ON m.workspace_id=w AND m.user_id=a.requested_by
    LEFT JOIN public.users u ON u.id=m.user_id
    WHERE q IS NULL OR q IN (a.task_id,a.run_id,a.plan_id,a.engine_run_id,a.attempt_key,
      a.requested_by,m.id,a.preflight_id) OR lower(a.confirmation_id)=q::text OR EXISTS (
        SELECT FROM facts f WHERE f.request_id=q AND f.task_id=a.task_id AND f.task_run_id=a.run_id
        AND f.plan_id=a.plan_id AND f.requested_by=a.requested_by
      )
    ORDER BY a.sort_at DESC,a.task_id,a.run_id,a.preflight_id LIMIT 21
  ), deliveries AS MATERIALIZED (
    SELECT p.run_id,d.id,d.qualification_event_id,d.created_at,
      (p.member_admin OR g.owner_membership_id IS NULL OR g.owner_membership_id=p.member_id
        OR m.status <> 'active' OR u.status <> 'active') AS can_read
    FROM page p JOIN public.followup_delivery d ON d.workspace_id=w
      AND split_part(lower(d.candidate_batch_ref),':',2)=p.engine_run_id::text
      AND lower(d.candidate_batch_ref) ~ '^qualify:[0-9a-f-]{36}:[0-9]+$'
    JOIN public.followup_engagement g ON g.workspace_id=w AND g.id=d.engagement_id AND g.product_line_id=d.icp_id
    LEFT JOIN public.membership m ON m.workspace_id=w AND m.id=g.owner_membership_id
    LEFT JOIN public.users u ON u.id=m.user_id
    JOIN public.qualified_lead l ON l.workspace_id=w AND l.id=d.qualified_lead_id
      AND l.event_id=d.qualification_event_id AND lower(l.lead_id)=d.lead_id::text
      AND lower(l.snapshot#>>'{company_ref,canonical_company_id}')=g.buyer_company_id::text
      AND l.snapshot->>'snapshot_version'=d.snapshot_version::text
      AND lower(l.snapshot->>'workspace_id')=w::text AND lower(l.snapshot->>'lead_id')=d.lead_id::text
      AND lower(l.snapshot->>'icp_id')=d.icp_id::text AND l.snapshot->>'candidate_batch_ref'=d.candidate_batch_ref
      AND l.snapshot->>'redacted' IS DISTINCT FROM 'true'
      AND (NOT l.snapshot ? 'discovery_source_ref' OR (
        l.snapshot#>>'{discovery_source_ref,run_id}'=p.engine_run_id::text
        AND d.discovery_source_refs=jsonb_build_array(l.snapshot->'discovery_source_ref')))
    WHERE p.dispatch_state IN ('CONFIRMED','LATE_ACCEPTED')
  ), project_links AS (
    SELECT d.run_id,l.project_id,l.source_id,l.active FROM deliveries d
    JOIN public.purchase_source s ON s.workspace_id=w AND s.delivery_id=d.id
      AND s.origin='delivery' AND s.account='engine' AND s.revision=1 AND s.external_id=d.qualification_event_id
    JOIN public.purchase_link l ON l.workspace_id=w AND l.source_id=s.id
    JOIN public.purchase_project p ON p.workspace_id=w AND p.id=l.project_id AND p.seller_company_id=s.seller_company_id
  ), items AS (
    SELECT p.*,r.claimed_by IS NOT NULL AND r.closed_at IS NULL AS claimed,
      r.late_accepted_at AT TIME ZONE 'UTC' AS late_accepted_at,
      (SELECT max(l.at) AT TIME ZONE 'UTC' FROM public.audit_log l WHERE l.workspace_id=w
        AND l.realm='service' AND l.actor_id='saas-discovery-reconciler'
        AND l.action='discovery.dispatch.late_rejected' AND l.target=p.run_id::text) AS late_rejection,
      (SELECT jsonb_agg(jsonb_build_object('kind',f.kind,'value',f.value,'requestId',f.request_id,
        'version',f.version::text,'reference',f.reference,'at',f.observed_at,'isolated',f.isolated)
        ORDER BY f.observed_at,f.kind)
       FROM facts f WHERE f.task_id=p.task_id AND f.plan_id=p.plan_id AND f.requested_by=p.requested_by
         AND (f.task_run_id=p.run_id OR (f.task_run_id IS NULL AND f.request_id=p.preflight_id))) AS facts,
      (SELECT count(*) FROM deliveries d WHERE d.run_id=p.run_id) AS deliveries,
      (SELECT max(d.created_at) FROM deliveries d WHERE d.run_id=p.run_id) AS delivered_at,
      (SELECT bool_and(d.can_read IS TRUE) FROM deliveries d WHERE d.run_id=p.run_id) AS deliveries_readable,
      (SELECT count(DISTINCT a.project_id) FROM project_links a WHERE a.run_id=p.run_id AND a.active) AS projects,
      (SELECT count(DISTINCT e.id) FROM public.purchase_event e JOIN project_links a ON e.project_id=a.project_id
       WHERE e.workspace_id=w AND a.run_id=p.run_id AND (
         (e.kind='unlink' AND e.source_id=a.source_id)
         OR (e.kind IN ('correct','revoke') AND (a.active OR EXISTS (
           SELECT FROM public.purchase_event removed
           WHERE removed.workspace_id=w AND removed.project_id=a.project_id AND removed.source_id=a.source_id
             AND removed.kind='unlink' AND removed.version > e.version
         )))
       )) AS corrections
    FROM page p LEFT JOIN public.dispatch_review r ON r.workspace_id=w AND r.task_run_id=p.run_id
  )
  SELECT jsonb_build_object('observedAt',statement_timestamp(),
    'items',COALESCE((SELECT jsonb_agg(to_jsonb(i) - ARRAY['requested_by','confirmation_id','attempt_key','member_admin']
      ORDER BY i.sort_at DESC,i.task_id,i.run_id,i.preflight_id) FROM items i),'[]'::jsonb),
    'sales', (SELECT jsonb_build_object(
      'multiProjectBuyers',(SELECT count(*) FROM (SELECT buyer_id FROM public.purchase_project
        WHERE workspace_id=w AND buyer_id IS NOT NULL GROUP BY buyer_id HAVING count(*) > 1) b),
      'inboundOnly',(SELECT count(*) FROM (SELECT l.project_id FROM public.purchase_link l
        JOIN public.purchase_source s ON s.workspace_id=w AND s.id=l.source_id
        WHERE l.workspace_id=w AND l.active GROUP BY l.project_id HAVING
          bool_or(s.origin='mail' AND s.summary='OFFSITE_FIRST_INQUIRY') AND
          bool_and(s.origin='mail' AND s.kind='email' AND s.summary IN ('OFFSITE_FIRST_INQUIRY','INBOUND_MESSAGE'))) b),
      'corrections',(SELECT count(*) FROM public.purchase_event e
        WHERE e.workspace_id=w AND e.kind IN ('correct','unlink','revoke')))
      FROM public.purchase_mode m WHERE m.workspace_id=w)
  ) INTO result;
  RETURN result;
END $$;

-- Keep intake_role strictly independent of workspace grants while permitting super_admin workspace scope checks.
ALTER POLICY review_access ON public.admin_application_review USING (
  current_user='gain_saas_admin' AND EXISTS (
    SELECT FROM public.admin_intake_actor(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid))
  AND (target_workspace_id IS NULL OR target_workspace_id IN (
    SELECT g.workspace_id FROM public.admin_locked_grants(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid) g
    WHERE g.role IN ('super_admin','operator','reviewer','support')))
);

CREATE OR REPLACE FUNCTION public.admin_intake_source(ref uuid)
RETURNS TABLE(request_id uuid,payload text,supplements jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF session_user <> 'gain_saas_admin' OR NOT EXISTS (
    SELECT FROM public.admin_intake_actor(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid)
  ) THEN RETURN; END IF;
  PERFORM 1 FROM public.enterprise_application a WHERE a.reference=ref FOR UPDATE;
  IF EXISTS (SELECT FROM public.admin_application_review r WHERE r.reference=ref
      AND r.target_workspace_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM public.admin_locked_grants(NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid) g
        WHERE g.workspace_id=r.target_workspace_id AND g.role IN ('super_admin','operator','reviewer','support')))
  THEN RETURN; END IF;
  RETURN QUERY SELECT a.request_id,a.payload,COALESCE((
    SELECT jsonb_agg(jsonb_build_object('requestId',s.request_id,'payload',s.payload,'createdAt',s.created_at)
      ORDER BY s.created_at,s.id) FROM public.enterprise_supplement s WHERE s.reference=ref
  ),'[]'::jsonb) FROM public.enterprise_application a WHERE a.reference=ref;
END $$;

CREATE OR REPLACE FUNCTION public.admin_intake_target(target uuid,region text,number text)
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
    WHERE g.workspace_id=target AND g.role IN ('super_admin','operator','reviewer','support')) THEN RETURN NULL; END IF;
  SELECT e.id::text || '/' || e.xmin::text || '/' || e.owner_membership_id::text INTO result
    FROM public.enterprise e WHERE e.workspace_id=target AND e.verification_status='verified'
      AND upper(btrim(normalize(e.registration_region,NFKC)))=region AND upper(btrim(normalize(e.registration_number,NFKC)))=number
    FOR SHARE;
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION public.admin_execution_candidate(ws uuid, successor text, operation text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $$
DECLARE actor uuid := NULLIF(current_setting('app.current_admin_user_id',true),'')::uuid;
DECLARE binding text;
BEGIN
  IF session_user <> 'gain_saas_admin' OR operation NOT IN ('transfer','recovery')
     OR NOT EXISTS (SELECT FROM public.admin_intake_actor(actor))
     OR NOT EXISTS (SELECT FROM public.admin_locked_grants(actor) g WHERE g.workspace_id=ws
                    AND g.role IN ('super_admin','operator','reviewer','support')) THEN RETURN NULL; END IF;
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

CREATE OR REPLACE FUNCTION public.admin_execution_state(ref uuid)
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
      AND g.role IN ('super_admin','operator','reviewer','support'))) THEN RETURN NULL; END IF;
  SELECT * INTO c FROM public.enterprise_execution_clearance WHERE reference=ref AND executed_at IS NOT NULL;
  IF FOUND THEN RETURN jsonb_build_object('state','completed','workspaceId',c.workspace_id,'executedAt',c.executed_at); END IF;
  IF EXISTS (SELECT FROM public.enterprise_execution_clearance
    WHERE reference=ref AND review_version=r.version AND revoked_at IS NULL AND expires_at>clock_timestamp()
      AND approved_evidence=r.evidence) THEN RETURN jsonb_build_object('state','ready'); END IF;
  RETURN jsonb_build_object('state','waiting');
END $$;

COMMIT;
