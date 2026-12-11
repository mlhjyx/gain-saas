BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- closed_at 只能由触发器维护：同状态更新时保留原值，直接改 closed_at 也会被覆盖回去，
-- 避免误写导致到期擦除漏擦（置空）或提前擦除（写早）。
CREATE OR REPLACE FUNCTION public.cooperation_intent_track_closed_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status = 'CLOSED' THEN
    IF TG_OP = 'UPDATE' AND OLD.status = 'CLOSED' THEN
      NEW.closed_at := COALESCE(OLD.closed_at, statement_timestamp() AT TIME ZONE 'UTC');
    ELSE
      NEW.closed_at := statement_timestamp() AT TIME ZONE 'UTC';
    END IF;
  ELSE
    NEW.closed_at := NULL;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.cooperation_intent_track_closed_at() FROM PUBLIC;

DROP TRIGGER cooperation_intent_track_closed_at ON public.cooperation_intent;
CREATE TRIGGER cooperation_intent_track_closed_at
BEFORE INSERT OR UPDATE OF status, closed_at ON public.cooperation_intent
FOR EACH ROW EXECUTE FUNCTION public.cooperation_intent_track_closed_at();

ALTER TABLE public.cooperation_intent
  ADD CONSTRAINT cooperation_intent_closed_at_matches_status
  CHECK ((status = 'CLOSED') = (closed_at IS NOT NULL)) NOT VALID;

COMMIT;

ALTER TABLE public.cooperation_intent VALIDATE CONSTRAINT cooperation_intent_closed_at_matches_status;
