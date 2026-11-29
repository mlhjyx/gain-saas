-- Wave 3 I3: 外联高并发弹性 Worker 基础设施
-- 1) outreach_mailbox: IMAP FOR UPDATE SKIP LOCKED 分布式租约 + 单箱指数退避（防单个慢/故障海外信箱拖垮其余租户）
-- 2) outreach_batch: Worker 批次抢占租约（替代会话级 pg_try_advisory_lock，100% 兼容 PgBouncer Transaction Pooling）
-- 遵循 #43 生产非 superuser (NOSUPERUSER NOBYPASSRLS) 迁移策略对等原则。

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.outreach_mailbox
  ADD COLUMN IF NOT EXISTS imap_lease_token UUID,
  ADD COLUMN IF NOT EXISTS imap_lease_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS imap_consecutive_failures INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS imap_backoff_until TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS imap_last_error VARCHAR(500),
  ADD COLUMN IF NOT EXISTS imap_last_polled_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS outreach_mailbox_imap_claim_idx
  ON public.outreach_mailbox (state, imap_backoff_until, imap_lease_until)
  WHERE state = 'ACTIVE';

ALTER TABLE public.outreach_batch
  ADD COLUMN IF NOT EXISTS worker_lease_token UUID,
  ADD COLUMN IF NOT EXISTS worker_lease_until TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS outreach_batch_worker_lease_idx
  ON public.outreach_batch (id, worker_lease_until)
  WHERE worker_lease_token IS NOT NULL;

DO $$
DECLARE
  v_owner name := current_user;
BEGIN
  IF v_owner = 'gain_saas_app' THEN
    RAISE EXCEPTION 'Migration owner must not be runtime role gain_saas_app';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'outreach_mailbox'
      AND policyname = 'outreach_mailbox_definer_helper_select'
  ) THEN
    EXECUTE format(
      'CREATE POLICY outreach_mailbox_definer_helper_select ON public.outreach_mailbox FOR SELECT TO %I USING (true)',
      v_owner
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'outreach_mailbox'
      AND policyname = 'outreach_mailbox_definer_helper_update'
  ) THEN
    EXECUTE format(
      'CREATE POLICY outreach_mailbox_definer_helper_update ON public.outreach_mailbox FOR UPDATE TO %I USING (true) WITH CHECK (true)',
      v_owner
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'outreach_batch'
      AND policyname = 'outreach_batch_definer_helper_select'
  ) THEN
    EXECUTE format(
      'CREATE POLICY outreach_batch_definer_helper_select ON public.outreach_batch FOR SELECT TO %I USING (true)',
      v_owner
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'outreach_batch'
      AND policyname = 'outreach_batch_definer_helper_update'
  ) THEN
    EXECUTE format(
      'CREATE POLICY outreach_batch_definer_helper_update ON public.outreach_batch FOR UPDATE TO %I USING (true) WITH CHECK (true)',
      v_owner
    );
  END IF;
END
$$;

-- 事务级 FOR UPDATE SKIP LOCKED 认领到期且未处于退避/未持有效租约的活跃 IMAP 信箱（PgBouncer Transaction Pooling 安全）
CREATE OR REPLACE FUNCTION public.app_claim_byo_imap_mailboxes(
  p_limit integer,
  p_now timestamptz,
  p_lease_token uuid,
  p_lease_until timestamptz
)
RETURNS TABLE(
  id uuid,
  workspace_id uuid,
  address text,
  auth_mode text,
  imap_host text,
  imap_port integer,
  imap_secure boolean,
  imap_mailbox text,
  credentials_ciphertext text,
  oauth_token_expires_at timestamptz,
  imap_consecutive_failures integer,
  imap_backoff_until timestamptz
)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH due AS (
    SELECT m.id
    FROM public.outreach_mailbox m
    JOIN public.workspace w ON w.id = m.workspace_id
    WHERE m.state = 'ACTIVE'
      AND w.status = 'ACTIVE'::"WorkspaceStatus"
      AND (m.imap_lease_token IS NULL OR m.imap_lease_until IS NULL OR m.imap_lease_until <= p_now)
      AND (m.imap_backoff_until IS NULL OR m.imap_backoff_until <= p_now)
    ORDER BY COALESCE(m.imap_last_polled_at, '1970-01-01T00:00:00Z'::timestamptz) ASC, m.id ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 40), 500))
    FOR UPDATE OF m SKIP LOCKED
  )
  UPDATE public.outreach_mailbox m
  SET imap_lease_token = p_lease_token,
      imap_lease_until = p_lease_until
  FROM due
  WHERE m.id = due.id
  RETURNING
    m.id,
    m.workspace_id,
    m.address::text,
    m.auth_mode::text,
    m.imap_host::text,
    m.imap_port,
    m.imap_secure,
    m.imap_mailbox::text,
    m.credentials_ciphertext,
    m.oauth_token_expires_at,
    m.imap_consecutive_failures,
    m.imap_backoff_until
$$;

REVOKE ALL ON FUNCTION public.app_claim_byo_imap_mailboxes(integer, timestamptz, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_byo_imap_mailboxes(integer, timestamptz, uuid, timestamptz) TO gain_saas_app;

-- 释放 IMAP 信箱租约并回写退避状态（按 lease_token 校验归属，防止超时迟到协程覆盖新租约）
CREATE OR REPLACE FUNCTION public.app_release_byo_imap_mailbox(
  p_mailbox_id uuid,
  p_lease_token uuid,
  p_now timestamptz,
  p_success boolean,
  p_backoff_until timestamptz,
  p_error text
)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH updated AS (
    UPDATE public.outreach_mailbox
    SET imap_lease_token = NULL,
        imap_lease_until = NULL,
        imap_last_polled_at = p_now,
        imap_consecutive_failures = CASE WHEN p_success THEN 0 ELSE imap_consecutive_failures + 1 END,
        imap_backoff_until = CASE WHEN p_success THEN NULL ELSE p_backoff_until END,
        imap_last_error = CASE WHEN p_success THEN NULL ELSE LEFT(COALESCE(p_error, 'IMAP_POLL_FAILED'), 500) END
    WHERE id = p_mailbox_id
      AND imap_lease_token = p_lease_token
    RETURNING 1
  )
  SELECT COUNT(*)::integer FROM updated
$$;

REVOKE ALL ON FUNCTION public.app_release_byo_imap_mailbox(uuid, uuid, timestamptz, boolean, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_release_byo_imap_mailbox(uuid, uuid, timestamptz, boolean, timestamptz, text) TO gain_saas_app;

-- 事务级 FOR UPDATE SKIP LOCKED 抢占发送批次 Worker 租约（零会话 advisory lock，零长事务占连接）
CREATE OR REPLACE FUNCTION public.app_claim_outreach_batch_lease(
  p_batch_id uuid,
  p_lease_token uuid,
  p_now timestamptz,
  p_lease_until timestamptz
)
RETURNS TABLE(outcome text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_locked_id uuid;
  v_lease_token uuid;
  v_lease_until timestamptz;
BEGIN
  SELECT b.id, b.worker_lease_token, b.worker_lease_until
  INTO v_locked_id, v_lease_token, v_lease_until
  FROM public.outreach_batch b
  WHERE b.id = p_batch_id
  FOR UPDATE SKIP LOCKED;

  IF v_locked_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.outreach_batch b WHERE b.id = p_batch_id) THEN
      RETURN QUERY SELECT 'LOCKED'::text;
    ELSE
      RETURN QUERY SELECT 'NOT_FOUND'::text;
    END IF;
    RETURN;
  END IF;

  IF v_lease_token IS NOT NULL AND v_lease_until IS NOT NULL AND v_lease_until > p_now THEN
    RETURN QUERY SELECT 'LOCKED'::text;
    RETURN;
  END IF;

  UPDATE public.outreach_batch
  SET worker_lease_token = p_lease_token,
      worker_lease_until = p_lease_until
  WHERE id = p_batch_id;

  RETURN QUERY SELECT 'ACQUIRED'::text;
END
$$;

REVOKE ALL ON FUNCTION public.app_claim_outreach_batch_lease(uuid, uuid, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_outreach_batch_lease(uuid, uuid, timestamptz, timestamptz) TO gain_saas_app;

CREATE OR REPLACE FUNCTION public.app_release_outreach_batch_lease(
  p_batch_id uuid,
  p_lease_token uuid
)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH updated AS (
    UPDATE public.outreach_batch
    SET worker_lease_token = NULL,
        worker_lease_until = NULL
    WHERE id = p_batch_id
      AND worker_lease_token = p_lease_token
    RETURNING 1
  )
  SELECT COUNT(*)::integer FROM updated
$$;

REVOKE ALL ON FUNCTION public.app_release_outreach_batch_lease(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_release_outreach_batch_lease(uuid, uuid) TO gain_saas_app;

COMMIT;
