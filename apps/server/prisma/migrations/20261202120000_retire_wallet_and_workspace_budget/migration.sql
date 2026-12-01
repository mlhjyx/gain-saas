BEGIN;

SET LOCAL lock_timeout = '5s';

-- 先解除归因视图对成本台账和授权计划辅助视图的依赖。
-- 列集合改变，需重建视图并恢复调用者权限与读授权。
DROP VIEW public."v_outcome_chain" RESTRICT;
DROP VIEW public."v_campaign_attribution" RESTRICT;
DROP VIEW public."v_campaign_authorized_plans" RESTRICT;

CREATE VIEW public."v_campaign_attribution" WITH (security_invoker = true) AS
WITH "qgo_stats" AS (
  SELECT q."workspace_id", q."campaign_id", count(*)::bigint AS "qgo_count"
  FROM public."qgo" AS q
  WHERE q."campaign_id" IS NOT NULL
  GROUP BY 1, 2
),
"sao_stats" AS (
  SELECT
    q."workspace_id",
    q."campaign_id",
    count(DISTINCT s."id") FILTER (WHERE s."state" = 'ACCEPTED')::bigint AS "sao_count",
    count(DISTINCT s."id") FILTER (
      WHERE s."state" = 'ACCEPTED' AND o."outcome" IN ('MEETING_BOOKED', 'QUOTE_SENT', 'WON')
    )::bigint AS "positive_count",
    count(DISTINCT s."id") FILTER (
      WHERE s."state" = 'ACCEPTED' AND o."outcome" = 'REPLIED'
    )::bigint AS "reply_count",
    count(DISTINCT s."id") FILTER (
      WHERE s."state" = 'ACCEPTED' AND o."outcome" IN ('LOST', 'NO_RESPONSE', 'DISQUALIFIED')
    )::bigint AS "negative_count"
  FROM public."qgo" AS q
  JOIN public."sao" AS s
    ON s."qgo_id" = q."id" AND s."workspace_id" = q."workspace_id"
  LEFT JOIN public."opportunity_outcome" AS o
    ON o."sao_id" = s."id" AND o."workspace_id" = s."workspace_id"
  WHERE q."campaign_id" IS NOT NULL
  GROUP BY 1, 2
)
SELECT
  c."workspace_id",
  c."id" AS "campaign_id",
  c."name" AS "campaign_name",
  c."status"::text AS "campaign_status",
  COALESCE(qs."qgo_count", 0)::bigint AS "qgo_count",
  COALESCE(ss."sao_count", 0)::bigint AS "sao_count",
  COALESCE(ss."positive_count", 0)::bigint AS "positive_count",
  COALESCE(ss."reply_count", 0)::bigint AS "reply_count",
  COALESCE(ss."negative_count", 0)::bigint AS "negative_count"
FROM public."campaign" AS c
LEFT JOIN "qgo_stats" AS qs
  ON qs."workspace_id" = c."workspace_id" AND qs."campaign_id" = c."id"
LEFT JOIN "sao_stats" AS ss
  ON ss."workspace_id" = c."workspace_id" AND ss."campaign_id" = c."id";

CREATE VIEW public."v_outcome_chain" WITH (security_invoker = true) AS
SELECT
  o."workspace_id",
  o."id" AS "outcome_id",
  o."outcome" AS "outcome_type",
  o."occurred_at",
  o."source" AS "outcome_source",
  s."id" AS "sao_id",
  s."state" AS "sao_state",
  q."id" AS "qgo_id",
  q."campaign_id",
  CASE
    WHEN q."campaign_id" IS NULL THEN 'ORGANIC'
    WHEN c."id" IS NULL THEN 'UNKNOWN'
    ELSE 'CAMPAIGN'
  END AS "attribution_type"
FROM public."opportunity_outcome" AS o
JOIN public."sao" AS s
  ON s."id" = o."sao_id" AND s."workspace_id" = o."workspace_id"
JOIN public."qgo" AS q
  ON q."id" = s."qgo_id" AND q."workspace_id" = s."workspace_id"
LEFT JOIN public."campaign" AS c
  ON c."id" = q."campaign_id" AND c."workspace_id" = q."workspace_id";

GRANT SELECT ON public."v_campaign_attribution", public."v_outcome_chain" TO gain_saas_app;

-- 价目函数的返回类型依赖价目表，钱包辅助函数均须在删表前移除。
DROP FUNCTION public.app_list_expired_wallet_holds(INTEGER) RESTRICT;
DROP FUNCTION public.app_ops_list_wallet_accounts(INTEGER, INTEGER) RESTRICT;
DROP FUNCTION public.app_ops_wallet_profit_summary(TIMESTAMPTZ, TIMESTAMPTZ, UUID) RESTRICT;
DROP FUNCTION public.app_ops_create_price_card(VARCHAR, VARCHAR, VARCHAR, BIGINT, INTEGER, BOOLEAN) RESTRICT;
DROP FUNCTION public.app_ops_update_price_card(UUID, VARCHAR, VARCHAR, BIGINT, INTEGER, BOOLEAN) RESTRICT;

-- 表所属索引、约束和 RLS 策略随表移除。先删除引用预占、批次和账户的流水。
DROP TABLE public."wallet_ledger" RESTRICT;
DROP TABLE public."wallet_hold" RESTRICT;
DROP TABLE public."wallet_credit_lot" RESTRICT;
DROP TABLE public."wallet_account" RESTRICT;
DROP TABLE public."billing_price_card" RESTRICT;
DROP TABLE public."workspace_budget_policy" RESTRICT;
DROP TABLE public."cost_ledger" RESTRICT;

COMMIT;
