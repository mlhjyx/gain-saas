BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.cooperation_intent ADD COLUMN closed_at timestamp(3);

CREATE FUNCTION public.cooperation_intent_track_closed_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;
  NEW.closed_at := CASE WHEN NEW.status = 'CLOSED'
    THEN statement_timestamp() AT TIME ZONE 'UTC' END;
  RETURN NEW;
END;
$$;

-- Keep recording transitions even while the previous web version is running.
CREATE TRIGGER cooperation_intent_track_closed_at
BEFORE INSERT OR UPDATE OF status ON public.cooperation_intent
FOR EACH ROW EXECUTE FUNCTION public.cooperation_intent_track_closed_at();

CREATE INDEX cooperation_intent_status_closed_at_id_idx
  ON public.cooperation_intent (status, closed_at, id);

COMMIT;
