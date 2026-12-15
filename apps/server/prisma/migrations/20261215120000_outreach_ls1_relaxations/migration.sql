-- L-S1 outreach relaxations:
-- - S-21: allow multiple DRAFT versions per (batch_id, contact_ref); enforce uniqueness only on active submitted/approved/sent drafts.
-- - S-32: optional explicit experiment_id on outreach_batch so holdout applies only to explicitly participating tasks.
-- - S-44: scoped lookup of pending workspace suppressions (SECURITY DEFINER, strictly bound to current_workspace_id()).
-- - S-160: draft author (created_by) & visibility ('workspace' | 'private') for assigned-member private drafts.

BEGIN;
SET LOCAL lock_timeout = '5s';

-- S-21: replace unconditional (batch_id, contact_ref) unique index with partial unique index for submitted/approved/sent drafts.
DROP INDEX IF EXISTS public.outreach_draft_batch_id_contact_ref_key;
CREATE INDEX IF NOT EXISTS outreach_draft_batch_id_contact_ref_idx
  ON public.outreach_draft (batch_id, contact_ref);
CREATE UNIQUE INDEX IF NOT EXISTS outreach_draft_batch_contact_active_key
  ON public.outreach_draft (batch_id, contact_ref)
  WHERE status IN ('PENDING_APPROVAL', 'APPROVED', 'SENT');

-- S-32: explicit experiment participation reference on outreach_batch.
ALTER TABLE public.outreach_batch
  ADD COLUMN IF NOT EXISTS experiment_id UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'outreach_batch_experiment_id_fkey'
      AND conrelid = 'public.outreach_batch'::regclass
  ) THEN
    ALTER TABLE public.outreach_batch
      ADD CONSTRAINT outreach_batch_experiment_id_fkey
      FOREIGN KEY (experiment_id) REFERENCES public.outreach_experiment(id)
      ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;

ALTER TABLE public.outreach_batch
  VALIDATE CONSTRAINT outreach_batch_experiment_id_fkey;

CREATE INDEX IF NOT EXISTS outreach_batch_workspace_id_experiment_id_idx
  ON public.outreach_batch (workspace_id, experiment_id);

-- S-160: draft creator and private visibility for assigned-member drafts.
ALTER TABLE public.outreach_draft
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(256),
  ADD COLUMN IF NOT EXISTS visibility VARCHAR(16) NOT NULL DEFAULT 'workspace';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'outreach_draft_visibility_check'
      AND conrelid = 'public.outreach_draft'::regclass
  ) THEN
    ALTER TABLE public.outreach_draft
      ADD CONSTRAINT outreach_draft_visibility_check
      CHECK (visibility IN ('workspace', 'private')) NOT VALID;
  END IF;
END $$;

ALTER TABLE public.outreach_draft
  VALIDATE CONSTRAINT outreach_draft_visibility_check;

CREATE INDEX IF NOT EXISTS outreach_draft_workspace_visibility_creator_idx
  ON public.outreach_draft (workspace_id, visibility, created_by);

-- S-44: scoped pending workspace suppression inspection (bound strictly to current_workspace_id()).
CREATE OR REPLACE FUNCTION public.app_list_workspace_pending_suppressions(p_limit integer DEFAULT 501)
RETURNS TABLE(
  id uuid,
  crypto_workspace_id uuid,
  recipient_secret text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  effective_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 501), 1000));
BEGIN
  IF ws IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT p.id, p.crypto_workspace_id, p.recipient_secret
    FROM public.outreach_global_suppression_pending p
    WHERE p.crypto_workspace_id = ws
      AND p.terminal_failed_at IS NULL
    ORDER BY p.next_attempt_at ASC, p.id ASC
    LIMIT effective_limit;
END
$$;

REVOKE ALL ON FUNCTION public.app_list_workspace_pending_suppressions(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_list_workspace_pending_suppressions(integer) TO gain_saas_app;

COMMIT;
