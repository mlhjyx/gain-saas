-- Apply separately by an authorized DBA only when enabling the platform internal bridge.
BEGIN;
GRANT EXECUTE ON FUNCTION public.admin_platform_actor(uuid) TO gain_saas_admin;
COMMIT;
