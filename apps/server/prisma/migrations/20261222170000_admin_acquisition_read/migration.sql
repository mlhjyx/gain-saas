BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Per-attempt attestations from an independently authorised producer. Neither
-- customer nor administrative runtimes can create them. No balances, amounts,
-- provider messages, contact details, request bodies or credentials.
CREATE TABLE public.admin_acquisition_evidence (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE,
  task_id uuid NOT NULL REFERENCES public.acquisition_task(id) ON DELETE CASCADE,
  task_run_id uuid,
  plan_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL,
  value text NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  reference uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  isolated boolean NOT NULL,
  PRIMARY KEY (workspace_id, request_id, kind, version),
  FOREIGN KEY (workspace_id, task_run_id) REFERENCES public.task_run(workspace_id, id) ON DELETE CASCADE,
  CHECK (
    (kind IN ('entitlement','balance','permission','capacity','source_denied') AND value IN ('blocked','cleared'))
    OR (kind='source_failed' AND value IN ('only_source_failed','partial','cleared'))
    OR (kind='cost' AND value IN ('charged','not_charged','pending','unknown'))
    OR (kind='sales_visible' AND task_run_id IS NOT NULL AND value IN ('visible','hidden','unknown'))
    OR (kind='early_adopted' AND task_run_id IS NOT NULL AND value ~ '^(0|[1-9][0-9]{0,8})$')
  )
);
CREATE INDEX admin_acquisition_evidence_run_idx ON public.admin_acquisition_evidence(workspace_id, task_id, task_run_id);
ALTER TABLE public.admin_acquisition_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_acquisition_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY acquisition_evidence_workspace ON public.admin_acquisition_evidence
  USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.admin_acquisition_evidence FROM PUBLIC, gain_saas_app;

-- Purchase RLS names only the customer role. Permit the non-bypass migration
-- owner to project counts solely inside the scoped management session.
CREATE POLICY admin_count ON public.purchase_mode FOR SELECT TO CURRENT_USER
  USING (session_user = 'gain_saas_admin' AND workspace_id = public.current_workspace_id());
CREATE POLICY admin_count ON public.purchase_project FOR SELECT TO CURRENT_USER
  USING (session_user = 'gain_saas_admin' AND workspace_id = public.current_workspace_id());
CREATE POLICY admin_count ON public.purchase_link FOR SELECT TO CURRENT_USER
  USING (session_user = 'gain_saas_admin' AND workspace_id = public.current_workspace_id());
CREATE POLICY admin_count ON public.purchase_source FOR SELECT TO CURRENT_USER
  USING (session_user = 'gain_saas_admin' AND workspace_id = public.current_workspace_id());
CREATE POLICY admin_count ON public.purchase_event FOR SELECT TO CURRENT_USER
  USING (session_user = 'gain_saas_admin' AND workspace_id = public.current_workspace_id());

CREATE FUNCTION public.admin_acquisition_read(w uuid, q uuid)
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
        AND g.role IN ('support','operator','reviewer')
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
  ), projects AS (
    SELECT DISTINCT d.run_id, l.project_id FROM deliveries d
    JOIN public.purchase_source s ON s.workspace_id=w AND s.delivery_id=d.id
      AND s.origin='delivery' AND s.account='engine' AND s.revision=1 AND s.external_id=d.qualification_event_id
    JOIN public.purchase_link l ON l.workspace_id=w AND l.source_id=s.id AND l.active
    JOIN public.purchase_project p ON p.workspace_id=w AND p.id=l.project_id AND p.seller_company_id=s.seller_company_id
  ), items AS (
    SELECT p.*,r.claimed_by IS NOT NULL AND r.closed_at IS NULL AS claimed,
      r.late_accepted_at,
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
      (SELECT count(*) FROM projects a WHERE a.run_id=p.run_id) AS projects,
      (SELECT count(*) FROM public.purchase_event e JOIN projects a ON e.project_id=a.project_id
       WHERE e.workspace_id=w AND a.run_id=p.run_id AND e.kind IN ('correct','unlink','revoke')) AS corrections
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
REVOKE ALL ON FUNCTION public.admin_acquisition_read(uuid,uuid) FROM PUBLIC, gain_saas_app;
COMMIT;
