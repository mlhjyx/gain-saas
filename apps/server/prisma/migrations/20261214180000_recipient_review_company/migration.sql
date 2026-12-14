BEGIN;
SET LOCAL lock_timeout = '3s';
-- NULL preserves the address-only scope of existing reviews.
ALTER TABLE public.outreach_recipient_review
  ADD COLUMN company_key TEXT,
  ADD COLUMN domain_key TEXT,
  ADD COLUMN company_released_at TIMESTAMPTZ;
GRANT UPDATE (company_released_at) ON public.outreach_recipient_review TO gain_saas_app;
CREATE INDEX outreach_recipient_review_workspace_id_company_key_status_idx
  ON public.outreach_recipient_review (workspace_id, company_key, status);
CREATE INDEX outreach_recipient_review_workspace_id_domain_key_status_idx
  ON public.outreach_recipient_review (workspace_id, domain_key, status);
COMMIT;
