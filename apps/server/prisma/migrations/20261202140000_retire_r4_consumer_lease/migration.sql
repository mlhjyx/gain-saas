BEGIN;

SET LOCAL lock_timeout = '5s';

-- 删除已退役平台消费者的租约、所有权代数及历史心跳和调度时间。
DROP TABLE public."r4_consumer_lease" RESTRICT;

COMMIT;
