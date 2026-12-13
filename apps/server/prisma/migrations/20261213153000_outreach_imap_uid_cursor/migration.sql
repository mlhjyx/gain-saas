-- IMAP 入站增量同步改造：
-- 1) outreach_mailbox 增加 UID 水位游标（imap_uid_validity / imap_last_uid / imap_cursor_folder / imap_cursor_since），
--    按 UID 增量拉取已读与未读新邮件，且不再篡改用户邮箱内的 \Seen 已读状态；
--    imap_cursor_since 固定首次同步/UIDVALIDITY 重建的 14 天回溯截止点，跨分页/退避/重启不漂移。
-- 2) 新增 v2 认领/释放函数、按工作空间认领函数与租约校验函数（保留 v1 签名兼容平滑发布），
--    支持全局防抖冷却（防止 web/worker 重复拉取）与回复页手动刷新防抖+租约保护。
-- 遵循非 superuser (NOSUPERUSER NOBYPASSRLS) 迁移策略对等原则。

BEGIN;

SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  v_owner name := current_user;
  v_is_super boolean;
  v_bypass_rls boolean;
  v_select_roles name[];
  v_update_roles name[];
BEGIN
  IF v_owner = 'gain_saas_app' THEN
    RAISE EXCEPTION 'Migration owner must not be runtime role gain_saas_app';
  END IF;

  SELECT r.rolsuper, r.rolbypassrls
  INTO v_is_super, v_bypass_rls
  FROM pg_catalog.pg_roles r
  WHERE r.rolname = v_owner;

  IF COALESCE(v_is_super, false) OR COALESCE(v_bypass_rls, false) THEN
    RAISE EXCEPTION 'Migration owner % must be NOSUPERUSER NOBYPASSRLS', v_owner;
  END IF;

  SELECT p.roles INTO v_select_roles
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'outreach_mailbox'
    AND p.policyname = 'outreach_mailbox_definer_helper_select';

  IF v_select_roles IS NULL OR NOT (v_owner = ANY(v_select_roles)) THEN
    RAISE EXCEPTION 'Migration owner % does not match outreach_mailbox_definer_helper_select roles (%)', v_owner, v_select_roles;
  END IF;

  SELECT p.roles INTO v_update_roles
  FROM pg_catalog.pg_policies p
  WHERE p.schemaname = 'public'
    AND p.tablename = 'outreach_mailbox'
    AND p.policyname = 'outreach_mailbox_definer_helper_update';

  IF v_update_roles IS NULL OR NOT (v_owner = ANY(v_update_roles)) THEN
    RAISE EXCEPTION 'Migration owner % does not match outreach_mailbox_definer_helper_update roles (%)', v_owner, v_update_roles;
  END IF;
END
$$;

ALTER TABLE public.outreach_mailbox
  ADD COLUMN IF NOT EXISTS imap_uid_validity BIGINT,
  ADD COLUMN IF NOT EXISTS imap_last_uid BIGINT,
  ADD COLUMN IF NOT EXISTS imap_cursor_folder VARCHAR(128),
  ADD COLUMN IF NOT EXISTS imap_cursor_since TIMESTAMPTZ;

-- 全局后台轮询认领（v2）：先过滤实际可拉取信箱再 LIMIT，返回 UID 水位并支持最短轮询间隔过滤。
CREATE OR REPLACE FUNCTION public.app_claim_byo_imap_mailboxes_v2(
  p_limit integer,
  p_now timestamptz,
  p_lease_token uuid,
  p_lease_until timestamptz,
  p_min_poll_before timestamptz DEFAULT NULL,
  p_allow_global_fallback boolean DEFAULT false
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
  imap_backoff_until timestamptz,
  imap_uid_validity bigint,
  imap_last_uid bigint,
  imap_cursor_folder text,
  imap_cursor_since timestamptz,
  imap_last_polled_at timestamptz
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
      AND (
        (m.credentials_ciphertext IS NOT NULL AND m.imap_host IS NOT NULL)
        OR (COALESCE(p_allow_global_fallback, false) AND m.credentials_ciphertext IS NULL)
      )
      AND (m.imap_lease_token IS NULL OR m.imap_lease_until IS NULL OR m.imap_lease_until <= p_now)
      AND (m.imap_backoff_until IS NULL OR m.imap_backoff_until <= p_now)
      AND (p_min_poll_before IS NULL OR m.imap_last_polled_at IS NULL OR m.imap_last_polled_at <= p_min_poll_before)
    ORDER BY COALESCE(m.imap_last_polled_at, '1970-01-01T00:00:00Z'::timestamptz) ASC, m.id ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 500))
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
    m.imap_backoff_until,
    m.imap_uid_validity,
    m.imap_last_uid,
    m.imap_cursor_folder::text,
    m.imap_cursor_since,
    m.imap_last_polled_at
$$;

REVOKE ALL ON FUNCTION public.app_claim_byo_imap_mailboxes_v2(integer, timestamptz, uuid, timestamptz, timestamptz, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_byo_imap_mailboxes_v2(integer, timestamptz, uuid, timestamptz, timestamptz, boolean) TO gain_saas_app;

-- 单工作空间手动刷新认领：强制校验 current_workspace_id()，仅认领实际可同步信箱，
-- 通过 FOR UPDATE SKIP LOCKED 租约 + p_min_poll_before 防抖保护避免重复打爆远端 IMAP。
CREATE OR REPLACE FUNCTION public.app_claim_workspace_byo_imap_mailboxes(
  p_workspace_id uuid,
  p_limit integer,
  p_now timestamptz,
  p_lease_token uuid,
  p_lease_until timestamptz,
  p_min_poll_before timestamptz DEFAULT NULL,
  p_allow_global_fallback boolean DEFAULT false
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
  imap_backoff_until timestamptz,
  imap_uid_validity bigint,
  imap_last_uid bigint,
  imap_cursor_folder text,
  imap_cursor_since timestamptz,
  imap_last_polled_at timestamptz
)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH due AS (
    SELECT m.id
    FROM public.outreach_mailbox m
    JOIN public.workspace w ON w.id = m.workspace_id
    WHERE m.workspace_id = p_workspace_id
      AND m.workspace_id = public.current_workspace_id()
      AND m.state = 'ACTIVE'
      AND w.status = 'ACTIVE'::"WorkspaceStatus"
      AND (
        (m.credentials_ciphertext IS NOT NULL AND m.imap_host IS NOT NULL)
        OR (COALESCE(p_allow_global_fallback, false) AND m.credentials_ciphertext IS NULL)
      )
      AND (m.imap_lease_token IS NULL OR m.imap_lease_until IS NULL OR m.imap_lease_until <= p_now)
      AND (m.imap_backoff_until IS NULL OR m.imap_backoff_until <= p_now)
      AND (p_min_poll_before IS NULL OR m.imap_last_polled_at IS NULL OR m.imap_last_polled_at <= p_min_poll_before)
    ORDER BY COALESCE(m.imap_last_polled_at, '1970-01-01T00:00:00Z'::timestamptz) ASC, m.id ASC
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 50))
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
    m.imap_backoff_until,
    m.imap_uid_validity,
    m.imap_last_uid,
    m.imap_cursor_folder::text,
    m.imap_cursor_since,
    m.imap_last_polled_at
$$;

REVOKE ALL ON FUNCTION public.app_claim_workspace_byo_imap_mailboxes(uuid, integer, timestamptz, uuid, timestamptz, timestamptz, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_claim_workspace_byo_imap_mailboxes(uuid, integer, timestamptz, uuid, timestamptz, timestamptz, boolean) TO gain_saas_app;

-- 校验当前进程是否仍持有未过期的有效信箱租约（防止配置变更或租约过期后慢任务继续入库）。
CREATE OR REPLACE FUNCTION public.app_check_byo_imap_lease(
  p_mailbox_id uuid,
  p_lease_token uuid,
  p_now timestamptz
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.outreach_mailbox m
    JOIN public.workspace w ON w.id = m.workspace_id
    WHERE m.id = p_mailbox_id
      AND m.state = 'ACTIVE'
      AND w.status = 'ACTIVE'::"WorkspaceStatus"
      AND m.imap_lease_token = p_lease_token
      AND m.imap_lease_until IS NOT NULL
      AND m.imap_lease_until > p_now
  )
$$;

REVOKE ALL ON FUNCTION public.app_check_byo_imap_lease(uuid, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_check_byo_imap_lease(uuid, uuid, timestamptz) TO gain_saas_app;

-- 释放 IMAP 信箱租约并原子推进 UID 水位（按 lease_token 校验归属；
-- 遵循 RFC 9051 §5.1 仅对 INBOX 忽略大小写，非 INBOX 目录区分大小写；同目标单调递增）。
CREATE OR REPLACE FUNCTION public.app_release_byo_imap_mailbox_v2(
  p_mailbox_id uuid,
  p_lease_token uuid,
  p_now timestamptz,
  p_success boolean,
  p_backoff_until timestamptz,
  p_error text,
  p_update_cursor boolean DEFAULT false,
  p_uid_validity bigint DEFAULT NULL,
  p_last_uid bigint DEFAULT NULL,
  p_cursor_folder text DEFAULT NULL,
  p_cursor_since timestamptz DEFAULT NULL
)
RETURNS integer
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH norm AS (
    SELECT
      COALESCE(p_update_cursor, false)
        AND p_uid_validity IS NOT NULL AND p_uid_validity >= 1
        AND p_last_uid IS NOT NULL AND p_last_uid >= 0 AND p_last_uid <= 4294967295
        AND p_cursor_folder IS NOT NULL AND LENGTH(TRIM(p_cursor_folder)) > 0 AS valid_cursor,
      CASE
        WHEN LOWER(TRIM(COALESCE(p_cursor_folder, ''))) = 'inbox' THEN 'INBOX'
        ELSE LEFT(TRIM(COALESCE(p_cursor_folder, '')), 128)
      END AS canon_folder
  ),
  updated AS (
    UPDATE public.outreach_mailbox m
    SET imap_lease_token = NULL,
        imap_lease_until = NULL,
        imap_last_polled_at = p_now,
        imap_consecutive_failures = CASE WHEN p_success THEN 0 ELSE m.imap_consecutive_failures + 1 END,
        imap_backoff_until = CASE WHEN p_success THEN NULL ELSE p_backoff_until END,
        imap_last_error = CASE WHEN p_success THEN NULL ELSE LEFT(COALESCE(p_error, 'IMAP_POLL_FAILED'), 500) END,
        imap_uid_validity = CASE WHEN n.valid_cursor THEN p_uid_validity ELSE m.imap_uid_validity END,
        imap_last_uid = CASE
          WHEN n.valid_cursor THEN
            CASE
              WHEN m.imap_uid_validity = p_uid_validity
                AND (CASE WHEN LOWER(TRIM(COALESCE(m.imap_cursor_folder, ''))) = 'inbox' THEN 'INBOX' ELSE TRIM(COALESCE(m.imap_cursor_folder, '')) END) = n.canon_folder
                THEN GREATEST(COALESCE(m.imap_last_uid, 0), p_last_uid)
              ELSE p_last_uid
            END
          ELSE m.imap_last_uid
        END,
        imap_cursor_folder = CASE WHEN n.valid_cursor THEN n.canon_folder ELSE m.imap_cursor_folder END,
        imap_cursor_since = CASE WHEN n.valid_cursor THEN p_cursor_since ELSE m.imap_cursor_since END
    FROM norm n
    WHERE m.id = p_mailbox_id
      AND m.imap_lease_token = p_lease_token
    RETURNING 1
  )
  SELECT COUNT(*)::integer FROM updated
$$;

REVOKE ALL ON FUNCTION public.app_release_byo_imap_mailbox_v2(uuid, uuid, timestamptz, boolean, timestamptz, text, boolean, bigint, bigint, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.app_release_byo_imap_mailbox_v2(uuid, uuid, timestamptz, boolean, timestamptz, text, boolean, bigint, bigint, text, timestamptz) TO gain_saas_app;

COMMIT;
