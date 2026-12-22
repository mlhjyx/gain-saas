BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
-- Published summaries only. The admin application never connects to production storage or writes snapshots.
CREATE TABLE public.admin_evidence (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE ON UPDATE CASCADE,
  kind text NOT NULL CHECK (kind IN ('source','database','backup','cost')),
  resource_id varchar(128) NOT NULL CHECK (resource_id ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]*$'),
  label varchar(100) NOT NULL,
  reference varchar(128) NOT NULL CHECK (reference ~ '^[a-zA-Z0-9][a-zA-Z0-9._:-]*$'),
  observed_at timestamptz(3) NOT NULL,
  valid_until timestamptz(3) NOT NULL CHECK (valid_until > observed_at),
  data_at timestamptz(3) CHECK (data_at <= observed_at),
  isolated boolean NOT NULL,
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND pg_column_size(payload) <= 262144),
  PRIMARY KEY (workspace_id, kind, resource_id, observed_at)
);
ALTER TABLE public.admin_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY admin_evidence_scope ON public.admin_evidence USING (workspace_id = public.current_workspace_id());
REVOKE ALL ON public.admin_evidence FROM PUBLIC, gain_saas_app;
COMMIT;
