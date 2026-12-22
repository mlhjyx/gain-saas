BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Read the same locked grants as session authentication. Never expose a user's
-- other memberships, a raw address, or a directory of unassigned accounts.
CREATE FUNCTION public.admin_directory_people(q text, w uuid)
RETURNS TABLE ("workspaceId" uuid, "userId" uuid, "membershipId" uuid, email text,
               role text, status text, "accountStatus" text, ambiguous boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  -- Count only visible active links, before applying the optional filter.
  -- A hidden grant must never affect a visible user's status.
  WITH visible AS (
    SELECT m.*, count(*) FILTER (WHERE m.status='active') OVER (PARTITION BY m.user_id) AS active_count
      FROM public.admin_locked_grants(nullif(current_setting('app.current_admin_user_id', true), '')::uuid) g
      JOIN public.membership m ON m.workspace_id = g.workspace_id
     WHERE session_user = 'gain_saas_admin' AND g.role IN ('support','operator','reviewer')
  )
  SELECT m.workspace_id, u.id, m.id,
         left(u.email, 1) || '***@' || left(split_part(u.email, '@', 2), 1) || '***',
         m.role, m.status, u.status, m.active_count > 1
    FROM visible m JOIN public.users u ON u.id = m.user_id
   WHERE (w IS NULL OR w = m.workspace_id)
     AND (q = '' OR lower(u.email) = lower(q) OR u.id::text = lower(q) OR m.id::text = lower(q))
$$;

-- This is the explicit onboarding reference, not a legal or billing identity.
CREATE FUNCTION public.admin_directory_companies(w uuid)
RETURNS TABLE ("workspaceId" uuid, "companyId" uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT s.id, s.onboarding_company_id
    FROM public.admin_locked_grants(nullif(current_setting('app.current_admin_user_id', true), '')::uuid) g
    JOIN public.workspace s ON s.id = g.workspace_id
   WHERE session_user = 'gain_saas_admin' AND g.role IN ('support','operator','reviewer')
     AND (w IS NULL OR w = g.workspace_id) AND s.onboarding_company_id IS NOT NULL
$$;

REVOKE ALL ON FUNCTION public.admin_directory_people(text,uuid), public.admin_directory_companies(uuid)
  FROM PUBLIC, gain_saas_app;
COMMIT;
