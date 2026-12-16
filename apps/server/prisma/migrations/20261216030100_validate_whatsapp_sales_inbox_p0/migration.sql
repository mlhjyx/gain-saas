BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_workspace_id_fkey";
ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_workspace_id_project_id_fkey";
ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_workspace_id_seller_buyer_fkey";
ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_workspace_id_created_by_fkey";
ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_workspace_id_confirmed_by_fkey";
ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_workspace_id_approved_by_fkey";
ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_workspace_id_revoked_by_fkey";
ALTER TABLE "purchase_quote_version" VALIDATE CONSTRAINT "purchase_quote_version_shape";

ALTER TABLE "purchase_quote_attachment" VALIDATE CONSTRAINT "purchase_quote_attachment_workspace_id_quote_version_id_fkey";
ALTER TABLE "purchase_quote_attachment" VALIDATE CONSTRAINT "purchase_quote_attachment_shape";

ALTER TABLE "purchase_quote_dispatch" VALIDATE CONSTRAINT "purchase_quote_dispatch_workspace_id_quote_version_id_fkey";
ALTER TABLE "purchase_quote_dispatch" VALIDATE CONSTRAINT "purchase_quote_dispatch_workspace_id_actor_membership_id_fkey";
ALTER TABLE "purchase_quote_dispatch" VALIDATE CONSTRAINT "purchase_quote_dispatch_shape";

ALTER TABLE "chat_personal_reminder" VALIDATE CONSTRAINT "chat_personal_reminder_workspace_id_fkey";
ALTER TABLE "chat_personal_reminder" VALIDATE CONSTRAINT "chat_personal_reminder_workspace_id_membership_id_fkey";
ALTER TABLE "chat_personal_reminder" VALIDATE CONSTRAINT "chat_personal_reminder_workspace_id_project_id_fkey";
ALTER TABLE "chat_personal_reminder" VALIDATE CONSTRAINT "chat_personal_reminder_workspace_id_quote_version_id_fkey";
ALTER TABLE "chat_personal_reminder" VALIDATE CONSTRAINT "chat_personal_reminder_shape";

COMMIT;
