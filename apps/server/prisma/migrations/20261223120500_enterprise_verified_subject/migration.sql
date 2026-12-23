-- Standalone. Reconcile conflicting verified subjects before deployment.
CREATE UNIQUE INDEX CONCURRENTLY enterprise_verified_subject ON public.enterprise
  (upper(btrim(normalize(registration_region,NFKC))),upper(btrim(normalize(registration_number,NFKC))))
  WHERE verification_status='verified';
