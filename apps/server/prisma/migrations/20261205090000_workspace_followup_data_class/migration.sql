BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE public.outreach_unsubscribe_token
  ADD COLUMN local_only boolean NOT NULL DEFAULT false;
ALTER TABLE public.outreach_bounce_writeback
  ADD COLUMN origin_kind text,
  ADD COLUMN origin_id uuid;
CREATE INDEX outreach_bounce_writeback_workspace_origin_idx
  ON public.outreach_bounce_writeback (workspace_id, origin_kind, origin_id);

CREATE TABLE public.followup_workspace_class (
  workspace_id uuid PRIMARY KEY REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  class text NOT NULL CHECK (class IN ('live', 'test', 'demo', 'unclassified')),
  version integer NOT NULL CHECK (version > 0),
  basis_code text NOT NULL CHECK (basis_code IN (
    'commercial_registration', 'registration_review', 'import_unverified', 'provisioning',
    'historical_name_v1', 'historical_qq_v1', 'historical_unverified_v1', 'ops_review'
  )),
  classified_at timestamptz NOT NULL DEFAULT now(),
  classified_by_ref uuid,
  reason_code text CHECK (reason_code IN (
    'verified_business', 'verified_test', 'verified_demo', 'insufficient_evidence', 'correction'
  )),
  CHECK ((basis_code = 'ops_review') = (classified_by_ref IS NOT NULL AND reason_code IS NOT NULL))
);

CREATE TABLE public.followup_workspace_class_change (
  workspace_id uuid NOT NULL REFERENCES public.followup_workspace_class(workspace_id) ON DELETE RESTRICT ON UPDATE CASCADE,
  class text NOT NULL CHECK (class IN ('live', 'test', 'demo', 'unclassified')),
  version integer NOT NULL CHECK (version > 0),
  basis_code text NOT NULL,
  classified_at timestamptz NOT NULL,
  classified_by_ref uuid,
  reason_code text,
  PRIMARY KEY (workspace_id, version)
);

CREATE TABLE public.followup_source_stamp (
  workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  origin_kind text NOT NULL CHECK (origin_kind IN ('qgo', 'outcome', 'reply', 'send')),
  origin_id uuid NOT NULL,
  origin_revision integer NOT NULL CHECK (origin_revision > 0),
  actor_kind text NOT NULL CHECK (actor_kind IN ('member', 'imap', 'execution', 'unknown')),
  source_category text CHECK (source_category IN ('seller_confirmed', 'system_observed', 'test_or_demo')),
  workspace_class text NOT NULL CHECK (workspace_class IN ('live', 'test', 'demo', 'unclassified')),
  class_version integer NOT NULL CHECK (class_version >= 0),
  state text NOT NULL CHECK (state IN ('classified', 'held')),
  CHECK ((state = 'classified') = (source_category IS NOT NULL)),
  CHECK (workspace_class NOT IN ('test', 'demo') OR source_category IS NOT DISTINCT FROM 'test_or_demo'),
  CHECK (workspace_class <> 'unclassified' OR source_category IS NULL OR source_category = 'test_or_demo'),
  PRIMARY KEY (workspace_id, origin_kind, origin_id, origin_revision)
);

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['followup_workspace_class', 'followup_workspace_class_change', 'followup_source_stamp']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (workspace_id = public.current_workspace_id())
       WITH CHECK (workspace_id = public.current_workspace_id())', tbl);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, gain_saas_app', tbl);
    EXECUTE format('GRANT SELECT ON public.%I TO gain_saas_app', tbl);
  END LOOP;
END
$$;

CREATE FUNCTION public.followup_class_audit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO public.followup_workspace_class_change (
    workspace_id, class, version, basis_code, classified_at, classified_by_ref, reason_code
  ) VALUES (
    NEW.workspace_id, NEW.class, NEW.version, NEW.basis_code, NEW.classified_at, NEW.classified_by_ref, NEW.reason_code
  );
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.followup_class_audit() FROM PUBLIC;

CREATE TRIGGER followup_class_audit AFTER INSERT OR UPDATE ON public.followup_workspace_class
FOR EACH ROW EXECUTE FUNCTION public.followup_class_audit();

CREATE FUNCTION public.app_register_followup_workspace(workspace_name text, registrant_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  needs_review boolean;
BEGIN
  IF ws IS NULL OR workspace_name IS NULL OR length(btrim(workspace_name)) NOT BETWEEN 1 AND 128 THEN
    RAISE check_violation USING MESSAGE = 'workspace context and registration name required';
  END IF;

  SELECT workspace_name ~* '验收|测试|演示|冒烟|联调|回归|试验|本地验证|预发验证|(^|[^a-z0-9])(f3[ab]?|test[0-9]*|testing|qa|demo|smoke|fixture|sandbox|e2e|uat)([^a-z0-9]|$)'
    OR lower(split_part(u.email, '@', 2)) ~ '(^|\.)(example\.(com|org|net)|test|invalid|local|localhost|mailpit|internal)$'
  INTO STRICT needs_review
  FROM public.users u WHERE u.id = registrant_id AND u.status = 'active';

  -- The primary key enforces a fresh insert. Updating a workspace in the same
  -- transaction cannot give this function permission to classify it.
  INSERT INTO public.workspace (id, name, updated_at) VALUES (ws, workspace_name, now());
  INSERT INTO public.followup_workspace_class (workspace_id, class, version, basis_code)
  VALUES (ws, CASE WHEN needs_review THEN 'unclassified' ELSE 'live' END, 1,
          CASE WHEN needs_review THEN 'registration_review' ELSE 'commercial_registration' END);
END
$$;
REVOKE ALL ON FUNCTION public.app_register_followup_workspace(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_register_followup_workspace(text, uuid) TO gain_saas_app;

CREATE FUNCTION public.app_update_followup_class(
  expected_version integer, new_class text, reason text, operator_id uuid
) RETURNS SETOF public.followup_workspace_class
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ws uuid := public.current_workspace_id();
  current_version integer;
BEGIN
  IF ws IS NULL OR NOT EXISTS (SELECT 1 FROM public.ops_user WHERE id = operator_id AND status = 'active') THEN
    RAISE insufficient_privilege USING MESSAGE = 'active operator and workspace context required';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('followup-class:' || ws, 0));
  PERFORM 1 FROM public.workspace WHERE id = ws AND status <> 'ARCHIVED' FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  SELECT version INTO current_version FROM public.followup_workspace_class WHERE workspace_id = ws;
  IF coalesce(current_version, 0) IS DISTINCT FROM expected_version THEN
    RETURN;
  END IF;

  RETURN QUERY
    INSERT INTO public.followup_workspace_class (workspace_id, class, version, basis_code, classified_by_ref, reason_code)
    VALUES (ws, new_class, expected_version + 1, 'ops_review', operator_id, reason)
    ON CONFLICT (workspace_id) DO UPDATE SET
      class = excluded.class, version = excluded.version, basis_code = excluded.basis_code,
      classified_at = excluded.classified_at, classified_by_ref = excluded.classified_by_ref,
      reason_code = excluded.reason_code
    RETURNING *;
END
$$;
REVOKE ALL ON FUNCTION public.app_update_followup_class(integer, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_update_followup_class(integer, text, text, uuid) TO gain_saas_app;

CREATE FUNCTION public.app_purge_followup_data()
RETURNS TABLE(table_name text, deleted integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  ws uuid := public.current_workspace_id();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.workspace WHERE id = ws AND status = 'ARCHIVED' AND status_note = 'PURGED') THEN
    RAISE insufficient_privilege USING MESSAGE = 'archived workspace purge required';
  END IF;

  DELETE FROM public.followup_source_stamp WHERE workspace_id = ws;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  table_name := 'followup_source_stamp';
  RETURN NEXT;
  DELETE FROM public.followup_workspace_class_change WHERE workspace_id = ws;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  table_name := 'followup_workspace_class_change';
  RETURN NEXT;
  DELETE FROM public.followup_workspace_class WHERE workspace_id = ws;
  GET DIAGNOSTICS deleted = ROW_COUNT;
  table_name := 'followup_workspace_class';
  RETURN NEXT;
END
$$;
REVOKE ALL ON FUNCTION public.app_purge_followup_data() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_purge_followup_data() TO gain_saas_app;

CREATE FUNCTION public.followup_stamp_fact() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  kind text := TG_ARGV[0];
  ws uuid;
  ws_class text;
  ws_version integer;
  source text;
  actor text;
  inherited text;
  revision integer := 1;
  related_send uuid;
  related_send_class text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF kind IN ('send', 'reply') THEN
      UPDATE public.outreach_bounce_writeback SET origin_kind = NULL, origin_id = NULL
        WHERE workspace_id = OLD.workspace_id AND origin_kind = kind AND origin_id = OLD.id;
    END IF;
    DELETE FROM public.followup_source_stamp
      WHERE workspace_id = OLD.workspace_id AND origin_kind = kind AND origin_id = OLD.id;
    RETURN OLD;
  END IF;
  ws := NEW.workspace_id;

  IF kind = 'send' AND TG_OP = 'UPDATE' THEN
    IF NEW.delivery_state IS DISTINCT FROM 'ACCEPTED'
       AND (NEW.delivery_state IS DISTINCT FROM 'NOT_SENT' OR NEW.smtp_status_code IS NULL) THEN
      RETURN NEW;
    END IF;
    -- Carry the classification of the attempt into its confirmed SMTP receipt.
    SELECT workspace_class, class_version, source_category
    INTO ws_class, ws_version, inherited
    FROM public.followup_source_stamp
    WHERE workspace_id = ws AND origin_kind = kind AND origin_id = NEW.id AND origin_revision = 1;
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
    revision := 2;
  ELSE
    PERFORM pg_advisory_xact_lock_shared(hashtextextended('followup-class:' || ws, 0));
    IF EXISTS (SELECT 1 FROM public.workspace WHERE id = ws AND status = 'ARCHIVED' AND status_note = 'PURGED') THEN
      RAISE check_violation USING MESSAGE = 'cannot record follow-up facts after workspace purge';
    END IF;
    SELECT class, version INTO ws_class, ws_version FROM public.followup_workspace_class WHERE workspace_id = ws;
    ws_class := coalesce(ws_class, 'unclassified');
    ws_version := coalesce(ws_version, 0);
  END IF;

  CASE kind
    WHEN 'qgo' THEN actor := 'member'; source := 'seller_confirmed';
    WHEN 'reply' THEN
      CASE current_setting('app.followup_reply_observer', true)
        WHEN 'bound_imap' THEN actor := 'imap'; source := 'system_observed';
        WHEN 'legacy_imap' THEN actor := 'imap';
        WHEN 'member' THEN actor := 'member'; source := 'seller_confirmed';
        ELSE actor := 'unknown';
      END CASE;
      related_send := nullif(current_setting('app.followup_reply_send_id', true), '')::uuid;
      IF related_send IS NOT NULL THEN
        SELECT source_category, workspace_class INTO inherited, related_send_class
        FROM public.followup_source_stamp
        WHERE workspace_id = ws AND origin_kind = 'send' AND origin_id = related_send AND origin_revision = 1;
        IF NEW.kind = 'BOUNCE' AND related_send_class IS DISTINCT FROM 'live' THEN
          source := NULL;
        END IF;
      END IF;
    WHEN 'outcome' THEN
      IF NEW.source = 'MANUAL' THEN
        actor := 'member'; source := 'seller_confirmed';
      ELSE
        SELECT s.actor_kind, s.source_category INTO actor, source
        FROM public.followup_source_stamp s
        WHERE s.workspace_id = ws AND s.origin_kind = 'reply'
          AND s.origin_id::text = NEW.source_event_id AND s.origin_revision = 1;
        actor := coalesce(actor, 'unknown');
      END IF;
      SELECT s.source_category INTO inherited
      FROM public.sao
      JOIN public.followup_source_stamp s ON s.workspace_id = sao.workspace_id
        AND s.origin_kind = 'qgo' AND s.origin_id = sao.qgo_id AND s.origin_revision = 1
      WHERE sao.workspace_id = ws AND sao.id = NEW.sao_id;
    WHEN 'send' THEN
      actor := 'execution';
      IF revision = 2 THEN source := 'system_observed'; END IF;
  END CASE;

  IF ws_class IN ('test', 'demo') OR inherited = 'test_or_demo' OR source = 'test_or_demo' THEN
    source := 'test_or_demo';
  ELSIF ws_class = 'unclassified' THEN
    source := NULL;
  END IF;

  INSERT INTO public.followup_source_stamp (
    workspace_id, origin_kind, origin_id, origin_revision, actor_kind, source_category, workspace_class, class_version, state
  ) VALUES (
    ws, kind, NEW.id, revision, actor, source, ws_class, ws_version,
    CASE WHEN source IS NULL THEN 'held' ELSE 'classified' END
  ) ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.followup_stamp_fact() FROM PUBLIC;

CREATE TRIGGER followup_stamp_qgo AFTER INSERT OR DELETE ON public.qgo
FOR EACH ROW EXECUTE FUNCTION public.followup_stamp_fact('qgo');
CREATE TRIGGER followup_stamp_outcome AFTER INSERT OR DELETE ON public.opportunity_outcome
FOR EACH ROW EXECUTE FUNCTION public.followup_stamp_fact('outcome');
CREATE TRIGGER followup_stamp_reply AFTER INSERT OR DELETE ON public.outreach_reply
FOR EACH ROW EXECUTE FUNCTION public.followup_stamp_fact('reply');
CREATE TRIGGER followup_stamp_send AFTER INSERT OR DELETE OR UPDATE OF delivery_state ON public.outreach_send
FOR EACH ROW EXECUTE FUNCTION public.followup_stamp_fact('send');

COMMIT;
