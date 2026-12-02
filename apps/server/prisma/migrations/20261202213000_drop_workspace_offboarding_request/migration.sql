BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE "public"."workspace_offboarding_request" RESTRICT;

COMMIT;
