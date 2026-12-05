BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Legacy login/logout used the operator's email here. Actor ID is already
-- stored separately and remains the correlation key for the audit record.
UPDATE public.audit_log
SET target = NULL
WHERE realm = 'ops' AND action IN ('ops.login', 'ops.logout') AND target LIKE '%@%';

-- The status event can be correlated by its user ID; clear its old email copy.
UPDATE public.audit_log
SET detail = jsonb_set(detail, '{email}', 'null'::jsonb, false)
WHERE realm = 'ops' AND action = 'ops.user.status' AND jsonb_typeof(detail->'email') = 'string';

COMMIT;
