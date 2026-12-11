BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.channel_cleanup_outbox (
  workspace_id uuid NOT NULL REFERENCES public.workspace (id),
  request_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('workspace', 'subject')),
  approved_scope jsonb NOT NULL CHECK (jsonb_typeof(approved_scope) = 'object'),
  requested_by text NOT NULL,
  requested_at timestamptz(6) NOT NULL DEFAULT now(),
  next_attempt_at timestamptz(6) NOT NULL DEFAULT now(),
  dispatched_at timestamptz(6),
  PRIMARY KEY (workspace_id, request_id, kind)
);

CREATE INDEX channel_cleanup_outbox_pending_idx
  ON public.channel_cleanup_outbox (next_attempt_at, workspace_id, request_id, kind)
  WHERE dispatched_at IS NULL;

ALTER TABLE public.channel_cleanup_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.channel_cleanup_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY channel_cleanup_outbox_tenant_isolation ON public.channel_cleanup_outbox TO gain_saas_app
  USING (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid)
  WITH CHECK (workspace_id = nullif(current_setting('app.current_workspace_id', true), '')::uuid);
CREATE POLICY channel_cleanup_outbox_definer_select ON public.channel_cleanup_outbox
  FOR SELECT TO CURRENT_USER USING (true);
CREATE POLICY channel_cleanup_outbox_definer_update ON public.channel_cleanup_outbox
  FOR UPDATE TO CURRENT_USER USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.channel_cleanup_outbox FROM PUBLIC, gain_saas_app;
GRANT SELECT, INSERT ON TABLE public.channel_cleanup_outbox TO gain_saas_app;
GRANT UPDATE (dispatched_at) ON TABLE public.channel_cleanup_outbox TO gain_saas_app;

CREATE FUNCTION public.app_claim_channel_cleanup_intent()
RETURNS TABLE (
  workspace_id uuid, request_id uuid, kind text, approved_scope jsonb,
  requested_by text, requested_at timestamptz
)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH candidate AS (
    SELECT item.workspace_id, item.request_id, item.kind
      FROM public.channel_cleanup_outbox AS item
     WHERE item.dispatched_at IS NULL AND item.next_attempt_at <= clock_timestamp()
     ORDER BY item.next_attempt_at, item.workspace_id, item.request_id, item.kind
     LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE public.channel_cleanup_outbox AS item SET next_attempt_at = clock_timestamp() + interval '15 seconds'
    FROM candidate
   WHERE (item.workspace_id, item.request_id, item.kind) =
         (candidate.workspace_id, candidate.request_id, candidate.kind)
  RETURNING item.workspace_id, item.request_id, item.kind, item.approved_scope, item.requested_by, item.requested_at
$$;

REVOKE ALL ON FUNCTION public.app_claim_channel_cleanup_intent() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_channel_cleanup_intent() TO gain_saas_app;

COMMIT;
