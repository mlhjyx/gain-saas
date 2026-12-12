/** Freeze the original target and the exact verified bytes accepted by a publish task. */
export const publishBatchFreezeMigration = String.raw`
ALTER TABLE channels.publish_tasks
  ADD COLUMN target_order smallint,
  ADD COLUMN frozen_target jsonb,
  ADD CONSTRAINT publish_tasks_frozen_target_check CHECK (
    (target_order IS NULL AND frozen_target IS NULL)
    OR (target_order IS NOT NULL AND target_order BETWEEN 1 AND 20
      AND frozen_target IS NOT NULL AND jsonb_typeof(frozen_target) = 'object')
  ) NOT VALID;

ALTER TABLE channels.publish_task_assets
  ADD COLUMN frozen_object_id uuid,
  ADD COLUMN frozen_sha256 text,
  ADD COLUMN frozen_size bigint,
  ADD COLUMN frozen_mime_type text,
  ADD CONSTRAINT publish_task_assets_snapshot_check CHECK (
    (frozen_object_id IS NULL AND frozen_sha256 IS NULL AND frozen_size IS NULL AND frozen_mime_type IS NULL)
    OR (frozen_object_id IS NOT NULL AND frozen_sha256 IS NOT NULL AND frozen_sha256 ~ '^[0-9a-f]{64}$'
      AND frozen_size IS NOT NULL AND frozen_size > 0
      AND frozen_mime_type IS NOT NULL AND frozen_mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'video/mp4'))
  ) NOT VALID;

ALTER TABLE channels.publish_tasks VALIDATE CONSTRAINT publish_tasks_frozen_target_check;
ALTER TABLE channels.publish_task_assets VALIDATE CONSTRAINT publish_task_assets_snapshot_check;

CREATE UNIQUE INDEX publish_tasks_target_order_idx
  ON channels.publish_tasks (workspace_id, batch_id, target_order) WHERE target_order IS NOT NULL;

CREATE FUNCTION channels.guard_publish_batch_intent()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, channels, pg_temp
AS $function$
BEGIN
  IF ROW(NEW.workspace_id, NEW.id, NEW.actor_id, NEW.idempotency_key, NEW.request_hash, NEW.content, NEW.platform_options)
     IS DISTINCT FROM
     ROW(OLD.workspace_id, OLD.id, OLD.actor_id, OLD.idempotency_key, OLD.request_hash, OLD.content, OLD.platform_options) THEN
    RAISE EXCEPTION 'publish batch intent is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER publish_batches_intent_immutable BEFORE UPDATE ON channels.publish_batches
  FOR EACH ROW EXECUTE FUNCTION channels.guard_publish_batch_intent();

CREATE FUNCTION channels.guard_publish_task_intent()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, channels, pg_temp
AS $function$
BEGIN
  IF (OLD.assets_frozen AND NOT NEW.assets_frozen)
     OR ROW(NEW.workspace_id, NEW.id, NEW.batch_id, NEW.channel_account_id, NEW.provider, NEW.execution_adapter,
            NEW.constraint_version, NEW.actor_id, NEW.idempotency_key, NEW.request_hash, NEW.content_type,
            NEW.title, NEW.body, NEW.platform_options, NEW.retry_of_task_id, NEW.target_order, NEW.frozen_target)
        IS DISTINCT FROM
        ROW(OLD.workspace_id, OLD.id, OLD.batch_id, OLD.channel_account_id, OLD.provider, OLD.execution_adapter,
            OLD.constraint_version, OLD.actor_id, OLD.idempotency_key, OLD.request_hash, OLD.content_type,
            OLD.title, OLD.body, OLD.platform_options, OLD.retry_of_task_id, OLD.target_order, OLD.frozen_target) THEN
    RAISE EXCEPTION 'publish task intent is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$function$;

CREATE TRIGGER publish_tasks_intent_immutable BEFORE UPDATE ON channels.publish_tasks
  FOR EACH ROW EXECUTE FUNCTION channels.guard_publish_task_intent();

CREATE FUNCTION channels.guard_publish_task_asset()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, channels, pg_temp
AS $function$
DECLARE
  task_frozen boolean;
  target_frozen jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT assets_frozen, frozen_target INTO task_frozen, target_frozen
      FROM channels.publish_tasks WHERE workspace_id = NEW.workspace_id AND id = NEW.task_id FOR SHARE;
    IF NOT task_frozen AND (target_frozen IS NULL OR NEW.frozen_object_id IS NOT NULL) THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION 'publish task asset binding is immutable or incomplete' USING ERRCODE = '23514';
END;
$function$;

CREATE TRIGGER publish_task_assets_immutable BEFORE INSERT OR UPDATE OR DELETE ON channels.publish_task_assets
  FOR EACH ROW EXECUTE FUNCTION channels.guard_publish_task_asset();
`;
