BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- 删除三处入口的旧明文计数，保留已写入的摘要键和其他用途的计数。
DELETE FROM public.auth_throttle
WHERE "key" ~ '^(tenant-login|ops-login|tenant-accept-invite):'
  AND "key" !~ '^(tenant-login|ops-login|tenant-accept-invite):[0-9a-f]{64}$';

COMMIT;
