-- No backfill. A pause without this original observation cannot authorize
-- protection. Old binaries can still record either kind of pause.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.employee_operation
  ADD COLUMN discovery_authority_after timestamptz,
  ADD CONSTRAINT employee_operation_discovery_authority_check
    CHECK (discovery_authority_after IS NULL OR (
      action = 'pause' AND pause_ordinal IS NOT NULL AND pause_ordinal > 0
      AND subject_binding IS NOT NULL AND isfinite(created_at)
      AND isfinite(discovery_authority_after) AND discovery_authority_after < created_at
    )) NOT VALID;
COMMIT;

-- Validate after releasing the exclusive lock. Keep the column on rollback
-- so that previously recorded evidence remains available for reconciliation.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.employee_operation VALIDATE CONSTRAINT employee_operation_discovery_authority_check;
COMMIT;
