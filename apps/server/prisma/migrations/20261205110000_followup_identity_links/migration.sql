BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Existing parents are small and this migration adds no columns or data to them.
CREATE UNIQUE INDEX qualified_lead_workspace_id_id_key ON qualified_lead(workspace_id, id);
CREATE INDEX qualified_lead_workspace_id_created_at_id_idx ON qualified_lead(workspace_id, created_at, id);
CREATE UNIQUE INDEX membership_workspace_id_id_key ON membership(workspace_id, id);
CREATE UNIQUE INDEX campaign_workspace_id_id_key ON campaign(workspace_id, id);

CREATE TABLE followup_engagement (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  buyer_company_id uuid NOT NULL,
  product_line_id uuid NOT NULL,
  owner_membership_id uuid,
  seller_company_id uuid,
  state text NOT NULL DEFAULT 'pending_contact'
    CHECK (state IN ('pending_contact', 'following_up', 'responded', 'opportunity', 'paused', 'closed')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  hold_reason text DEFAULT 'live_qualification_required',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, buyer_company_id, product_line_id),
  UNIQUE (workspace_id, id, product_line_id),
  FOREIGN KEY (workspace_id, owner_membership_id) REFERENCES membership(workspace_id, id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX followup_engagement_owner_state_idx
  ON followup_engagement(workspace_id, owner_membership_id, state, updated_at, id);

CREATE TABLE followup_delivery (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  engagement_id uuid NOT NULL,
  qualified_lead_id uuid NOT NULL,
  qualification_event_id text NOT NULL,
  lead_id uuid NOT NULL,
  icp_id uuid NOT NULL,
  icp_version integer CHECK (icp_version > 0),
  snapshot_version integer NOT NULL CHECK (snapshot_version IN (1, 2)),
  evidence_digest text CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  contact_revision integer CHECK (contact_revision > 0),
  campaign_id uuid,
  candidate_batch_ref text,
  discovery_source_refs jsonb NOT NULL DEFAULT '[]'::jsonb,
  valid_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, qualification_event_id),
  UNIQUE (workspace_id, qualified_lead_id),
  FOREIGN KEY (workspace_id, engagement_id, icp_id)
    REFERENCES followup_engagement(workspace_id, id, product_line_id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (workspace_id, qualified_lead_id)
    REFERENCES qualified_lead(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE,
  FOREIGN KEY (workspace_id, campaign_id)
    REFERENCES campaign(workspace_id, id) ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX followup_delivery_engagement_created_idx ON followup_delivery(workspace_id, engagement_id, created_at, id);
CREATE INDEX followup_delivery_lead_idx ON followup_delivery(workspace_id, lead_id);

CREATE TABLE followup_contact_plan_ref (
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  delivery_id uuid NOT NULL,
  upstream_plan_ref text,
  revision integer NOT NULL CHECK (revision >= 0),
  source_event_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending_upstream', 'available', 'expired', 'revoked', 'superseded')),
  missing_reason text,
  valid_until timestamptz,
  policy_version text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (status = 'pending_upstream' AND revision = 0 AND upstream_plan_ref IS NULL
      AND missing_reason IS NOT DISTINCT FROM 'upstream_contract_unavailable')
    OR
    (status <> 'pending_upstream' AND revision > 0 AND upstream_plan_ref IS NOT NULL AND missing_reason IS NULL)
  ),
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, delivery_id, revision),
  FOREIGN KEY (workspace_id, delivery_id) REFERENCES followup_delivery(workspace_id, id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX followup_contact_plan_ref_one_available
  ON followup_contact_plan_ref(workspace_id, delivery_id) WHERE status = 'available';

DO $rls$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['followup_engagement', 'followup_delivery', 'followup_contact_plan_ref'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format(
      'CREATE POLICY %I ON public.%I USING (workspace_id = public.current_workspace_id()) WITH CHECK (workspace_id = public.current_workspace_id())',
      relation || '_tenant_isolation', relation
    );
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, gain_saas_app', relation);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON public.%I TO gain_saas_app', relation);
  END LOOP;
END
$rls$;

GRANT UPDATE (contact_revision) ON followup_delivery TO gain_saas_app;
COMMIT;
