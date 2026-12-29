BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.admin_document_entitlement
  VALIDATE CONSTRAINT admin_document_entitlement_bytes_bound;

ALTER TABLE public.admin_document_change
  VALIDATE CONSTRAINT admin_document_change_bytes_bound,
  VALIDATE CONSTRAINT admin_document_change_mode_check,
  VALIDATE CONSTRAINT admin_document_change_reviewer_bound;

COMMIT;
