BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "chat_personal_reminder" VALIDATE CONSTRAINT "chat_personal_reminder_history_shape";
ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_shape_v2";
-- gs-allow SRV-PURCHASE-DROP 新约束 purchase_quote_version_shape_v2 已在上方完成 VALIDATE，替换旧 CHECK 约束
ALTER TABLE "purchase_quote_version" DROP CONSTRAINT "purchase_quote_version_shape";

COMMIT;
