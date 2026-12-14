BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public."purchase_source" VALIDATE CONSTRAINT "purchase_source_shape_v2";
ALTER TABLE public."purchase_source" DROP CONSTRAINT IF EXISTS "purchase_source_shape";
ALTER TABLE public."purchase_source" RENAME CONSTRAINT "purchase_source_shape_v2" TO "purchase_source_shape";
COMMIT;
