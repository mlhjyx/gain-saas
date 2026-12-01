BEGIN;

SET LOCAL lock_timeout = '5s';

-- 先删除引用撤销请求的投递尝试，保留 R4 消费者租约及相应权限。
DROP TABLE public."r4_revocation_attempt" RESTRICT;
DROP TABLE public."r4_revocation_request" RESTRICT;
DROP TABLE public."r4_revocation_sequence" RESTRICT;
DROP TABLE public."r4_platform_policy_state" RESTRICT;
DROP TABLE public."r4_revocation_outbox" RESTRICT;
DROP TABLE public."r4_egress_install_audit" RESTRICT;
DROP TABLE public."r4_channel_crawl_grant" RESTRICT;
DROP TABLE public."r4_platform_grant" RESTRICT;

COMMIT;
