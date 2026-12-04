WITH evidence AS (
  SELECT w.id, w.status = 'ARCHIVED' AND w.status_note IS NOT DISTINCT FROM 'PURGED' AS purged,
    w.created_at <= timestamp '2026-12-04 20:01:32' AS historical,
    w.name ~* '验收|测试|演示|冒烟|联调|回归|试验|本地验证|预发验证|(^|[^a-z0-9])(f3[ab]?|test[0-9]*|testing|qa|demo|smoke|fixture|sandbox|e2e|uat)([^a-z0-9]|$)' AS name_mark,
    w.name ~* '演示|(^|[^a-z0-9])demo([^a-z0-9]|$)' AS demo_name,
    registration.qq AS qq_registration,
    registration.test_domain AS test_domain_registration,
    EXISTS (
      SELECT 1 FROM public.membership m JOIN public.users u ON u.id = m.user_id
      WHERE m.workspace_id = w.id AND m.role = 'admin' AND lower(split_part(u.email, '@', 2)) = 'qq.com'
    ) AS qq_admin
  FROM public.workspace w
  CROSS JOIN LATERAL (
    SELECT
      coalesce(bool_or(lower(split_part(u.email, '@', 2)) = 'qq.com'), false) AS qq,
      coalesce(bool_or(lower(split_part(u.email, '@', 2)) ~ '(^|\.)(example\.(com|org|net)|test|invalid|local|localhost|mailpit|internal)$'), false) AS test_domain
    FROM public.audit_log a JOIN public.users u ON u.id::text = a.actor_id
    WHERE a.realm = 'tenant' AND a.action = 'auth.register' AND a.target = w.id::text
      AND (a.workspace_id = w.id OR a.workspace_id IS NULL)
  ) registration
), candidates AS (
  SELECT *,
    CASE WHEN name_mark AND demo_name THEN 'demo' WHEN name_mark OR qq_registration THEN 'test'
         ELSE 'unclassified' END AS class,
    CASE WHEN name_mark THEN 'historical_name_v1' WHEN qq_registration THEN 'historical_qq_v1'
         ELSE 'historical_unverified_v1' END AS basis_code
  FROM evidence
  WHERE historical
)
