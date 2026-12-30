import type { OpsDatabase } from '../ops/ops-database.service.js';

export interface QualityEngineRun {
  taskId: string;
  taskRunId: string;
  engineRunId: string;
  planId: string;
}

interface ObservedMoney {
  currency: string;
  units: string;
  scale: number;
}

export interface ModelUsageRow {
  task: string | null;
  operation: string | null;
  provider: string | null;
  model: string | null;
  calls: string;
  inputTokens: string | null;
  outputTokens: string | null;
  missingInputTokens: string;
  missingOutputTokens: string;
  providerReportedUsd: string | null;
  estimatedUsd: string | null;
  unclassifiedUsd: string | null;
  reportedCharges: ObservedMoney[];
  estimatedCharges: ObservedMoney[];
  chargesTruncated: boolean;
  confirmedZeroCalls: string;
  missingCostCalls: string;
  unprovenModelCalls: string;
}

export interface ModelUsageGroup {
  rows: ModelUsageRow[];
  truncated: boolean;
}

export interface SourceUsageRow {
  sourceClass: string;
  providers: string[];
  providersTruncated: boolean;
  queries: string;
  recordCount: string;
  acceptedCount: string;
  quarantinedCount: string;
  rejectedCount: string;
  governanceDeniedCount: string;
  duplicateCount: string;
  usageQuantity: string;
  recordedCostCents: string | null;
  materializedQueries: string;
  createdCompanyMutations: string | null;
}

export interface SourceYieldRow {
  provider: string;
  queries: string;
  recordCount: string;
  newQualifiedCount: string;
  observedCostMicrousd: string | null;
  costPerNewQualifiedMicrousd: string | null;
}

export interface DataOperationRow {
  provider: string | null;
  action: string | null;
  operations: string;
  reportedCharges: ObservedMoney[];
  estimatedCharges: ObservedMoney[];
  chargesTruncated: boolean;
  confirmedZeroOperations: string;
  missingCostOperations: string;
}

export interface QualityEngineReport {
  pendingModelCalls: string;
  models: ModelUsageGroup;
  run: {
    status: 'not_requested' | 'binding_unconfirmed' | 'bound';
    models: ModelUsageGroup | null;
    sources: SourceUsageRow[] | null;
    sourcesTruncated: boolean;
    sourceYields: SourceYieldRow[] | null;
    sourceYieldsTruncated: boolean;
    dataOperations: DataOperationRow[] | null;
    dataOperationsTruncated: boolean;
    ambiguousModelTraces: string;
  };
}

const LIMIT = 100;

export async function qualityEngine(
  database: OpsDatabase, workspaceId: string, from: Date, to: Date, run: QualityEngineRun | null,
): Promise<QualityEngineReport> {
  // Read the ledger, traces and receipts in a single snapshot. The workspace
  // condition is explicit even where the engine already enforces tenant RLS.
  return database.db.withWorkspace(workspaceId, async client => {
    await client.query("SET LOCAL statement_timeout = '8s'");
    const { rows: [row] } = await client.query<{ report: QualityEngineReport }>(
      `WITH bound_run AS MATERIALIZED (
        SELECT workspace_id, id, plan_id
        FROM public.discovery_run
        WHERE workspace_id = $1::uuid AND id = $4::uuid AND plan_id = $5::uuid
          AND lower(task_ref->>'taskId') = $6::uuid::text
          AND lower(task_ref->>'taskRunId') = $7::uuid::text
          AND (execution_contract_version <> 3 OR (task_ref ? 'workspaceId' AND task_ref ? 'planId'))
          AND (NOT (task_ref ? 'workspaceId') OR lower(task_ref->>'workspaceId') = $1::uuid::text)
          AND (NOT (task_ref ? 'planId') OR lower(task_ref->>'planId') = $5::uuid::text)
      ), model_ledger AS NOT MATERIALIZED (
        SELECT l.ref_id, lower(l.meta->>'runId') AS run_id, l.meta->>'costSource' AS cost_source, l.cost_usd,
          l.meta->>'executionContractVersion' = '3' AND l.meta->>'operationId' = l.ref_id AS v3,
          l.meta->'amountMicros' AS amount_micros, l.meta->>'currency' AS currency,
          (l.meta->'modelIdentityUnproven' = 'true'::jsonb) IS TRUE AS unproven_model
        FROM public.usage_ledger l
        WHERE l.workspace_id = $1::uuid AND l.ref_type = 'ai_trace' AND l.resource_type = 'ai_tokens'
      ), trace_ids AS (
        SELECT t.id FROM public.ai_trace t
        WHERE t.workspace_id = $1::uuid
          AND t.created_at >= ($2::timestamptz AT TIME ZONE 'UTC')
          AND t.created_at < ($3::timestamptz AT TIME ZONE 'UTC')
        UNION
        SELECT t.id FROM bound_run r
        JOIN model_ledger l ON l.run_id = r.id::text
        JOIN public.ai_trace t ON t.workspace_id = r.workspace_id AND t.id::text = l.ref_id
      ), evidence AS (
        SELECT t.id,
          (count(DISTINCT ROW(l.run_id, l.cost_source, l.cost_usd, l.v3, l.amount_micros, l.currency))
            FILTER (WHERE l.ref_id IS NOT NULL)) > 1 AS conflicts,
          CASE WHEN count(DISTINCT l.run_id) = 1 AND count(l.run_id) = count(l.ref_id)
            THEN min(l.run_id) END AS run_id,
          bool_or(l.run_id = $4::uuid::text) IS TRUE AS references_selected_run,
          min(l.cost_source) AS cost_source, min(l.cost_usd) AS cost_usd,
          bool_or(l.v3) IS TRUE AS v3, min(l.amount_micros::text) AS amount_micros, min(l.currency) AS currency,
          bool_or(l.unproven_model) AS unproven_model
        FROM trace_ids t
        LEFT JOIN model_ledger l ON l.ref_id = t.id::text
        GROUP BY t.id
      ), trace_facts AS (
        SELECT e.run_id, t.created_at, t.task, t.op, t.provider, t.model, t.input_tokens, t.output_tokens,
          CASE WHEN e.v3 THEN
            CASE WHEN NOT e.conflicts
              AND e.cost_source IN ('provider','confirmed_zero','token_estimate','tariff_estimate')
              AND e.amount_micros ~ '^[0-9]{1,16}$' AND e.currency ~ '^[A-Z]{3}$'
              AND t.meta->>'executionContractVersion' = '3' AND t.meta->>'operationId' = t.id::text
              AND t.meta->>'costSource' = e.cost_source AND lower(t.meta->>'runId') = e.run_id
              AND (t.meta->'amountMicros')::text = e.amount_micros AND t.meta->>'currency' = e.currency
              AND CASE WHEN e.amount_micros ~ '^[0-9]{1,16}$'
                THEN e.amount_micros::numeric <= 9007199254740991 ELSE false END
              AND (e.cost_source <> 'confirmed_zero' OR e.amount_micros = '0')
              THEN trim_scale(e.amount_micros::numeric * 0.000001) END
            WHEN t.meta->>'executionContractVersion' IS DISTINCT FROM '3'
              AND NOT e.conflicts AND (e.cost_usd IS NULL OR e.cost_usd = t.cost_usd)
              AND t.cost_usd >= 0 AND t.cost_usd < 'Infinity'::double precision
              THEN t.cost_usd::text::numeric END AS observed_amount,
          CASE WHEN e.v3 THEN e.currency ELSE 'USD' END AS currency,
          CASE WHEN e.v3 OR e.cost_usd = t.cost_usd THEN e.cost_source END AS cost_source,
          COALESCE(e.unproven_model, false) OR (t.meta->'modelIdentityUnproven' = 'true'::jsonb) IS TRUE AS unproven_model
        FROM evidence e
        JOIN public.ai_trace t ON t.id = e.id AND t.workspace_id = $1::uuid
      ), scoped_traces AS (
        SELECT 'workspace' AS scope, f.* FROM trace_facts f
        WHERE f.created_at >= ($2::timestamptz AT TIME ZONE 'UTC')
          AND f.created_at < ($3::timestamptz AT TIME ZONE 'UTC')
        UNION ALL
        SELECT 'run', f.* FROM trace_facts f JOIN bound_run r ON f.run_id = r.id::text
      ), model_entries AS (
        SELECT scope, CASE WHEN task ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' THEN task END AS task,
          CASE WHEN op ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' THEN op END AS operation,
          CASE WHEN provider ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' THEN provider END AS provider,
          CASE WHEN NOT unproven_model AND model ~ '^[A-Za-z0-9][A-Za-z0-9_./:@+-]{0,191}$' THEN model END AS model,
          input_tokens, output_tokens, currency, observed_amount, cost_source, unproven_model
        FROM scoped_traces
      ), model_groups AS (
        SELECT scope, task, operation, provider, model, count(*)::text AS calls,
          CASE WHEN bool_and((input_tokens >= 0) IS TRUE) THEN sum(input_tokens)::text END AS "inputTokens",
          CASE WHEN bool_and((output_tokens >= 0) IS TRUE) THEN sum(output_tokens)::text END AS "outputTokens",
          (count(*) FILTER (WHERE (input_tokens >= 0) IS NOT TRUE))::text AS "missingInputTokens",
          (count(*) FILTER (WHERE (output_tokens >= 0) IS NOT TRUE))::text AS "missingOutputTokens",
          (sum(observed_amount) FILTER (WHERE currency = 'USD' AND cost_source IN ('provider','confirmed_zero')))::text AS "providerReportedUsd",
          (sum(observed_amount) FILTER (WHERE currency = 'USD' AND cost_source IN ('token_estimate','tariff_estimate')))::text AS "estimatedUsd",
          (sum(observed_amount) FILTER (WHERE currency = 'USD' AND
            (cost_source IN ('provider','confirmed_zero','token_estimate','tariff_estimate')) IS NOT TRUE))::text AS "unclassifiedUsd",
          (count(*) FILTER (WHERE observed_amount IS NOT NULL AND cost_source = 'confirmed_zero'))::text AS "confirmedZeroCalls",
          (count(*) FILTER (WHERE observed_amount IS NULL))::text AS "missingCostCalls",
          (count(*) FILTER (WHERE unproven_model))::text AS "unprovenModelCalls",
          count(*) AS frequency
        FROM model_entries
        GROUP BY scope, task, operation, provider, model
      ), authorized_operations AS (
        SELECT o.id, o.workspace_id, o.kind, o.provider, o.action, o.cost
        FROM public.discovery_v3_operation o
        WHERE o.workspace_id = $1::uuid AND o.method <> 'local-query' AND o.send_authorized_at IS NOT NULL
          AND (($4::uuid IS NULL AND o.send_authorized_at >= $2::timestamptz AND o.send_authorized_at < $3::timestamptz)
            OR EXISTS (SELECT FROM bound_run r WHERE r.id = o.run_id AND r.workspace_id = o.workspace_id))
      ), data_entries AS (
        SELECT CASE WHEN o.provider ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' THEN o.provider END AS provider,
          CASE WHEN o.action ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' THEN o.action END AS action,
          o.cost->>'basis' AS basis, o.cost->>'currency' AS currency,
          CASE WHEN o.cost->>'currency' ~ '^[A-Z]{3}$' AND jsonb_typeof(o.cost->'amountMicros') = 'number'
            AND o.cost->>'amountMicros' ~ '^[0-9]{1,16}$'
            AND CASE WHEN o.cost->>'amountMicros' ~ '^[0-9]{1,16}$'
              THEN (o.cost->>'amountMicros')::numeric <= 9007199254740991 ELSE false END
            AND (o.cost->>'basis' IN ('PROVIDER_REPORTED','ESTIMATED')
              OR (o.cost->>'basis' = 'CONFIRMED_ZERO' AND o.cost->>'amountMicros' = '0'))
            THEN trim_scale((o.cost->>'amountMicros')::numeric * 0.000001) END AS observed_amount
        FROM authorized_operations o WHERE o.kind = 'TOOL'
      ), data_groups AS (
        SELECT provider, action, count(*)::text AS operations,
          (count(*) FILTER (WHERE observed_amount IS NOT NULL AND basis = 'CONFIRMED_ZERO'))::text AS "confirmedZeroOperations",
          (count(*) FILTER (WHERE observed_amount IS NULL))::text AS "missingCostOperations",
          row_number() OVER (ORDER BY count(*) DESC, provider, action) AS row_number
        FROM data_entries
        GROUP BY provider, action
      ), model_money AS (
        SELECT scope, jsonb_build_array(task, operation, provider, model) AS dimensions, currency,
          sum(observed_amount) FILTER (WHERE cost_source IN ('provider','confirmed_zero')) AS reported,
          sum(observed_amount) FILTER (WHERE cost_source IN ('token_estimate','tariff_estimate')) AS estimated
        FROM model_entries
        WHERE observed_amount IS NOT NULL
        GROUP BY scope, dimensions, currency
      ), data_money AS (
        SELECT 'data' AS scope, jsonb_build_array(provider, action) AS dimensions, currency,
          sum(observed_amount) FILTER (WHERE basis IN ('PROVIDER_REPORTED','CONFIRMED_ZERO')) AS reported,
          sum(observed_amount) FILTER (WHERE basis = 'ESTIMATED') AS estimated
        FROM data_entries
        WHERE observed_amount IS NOT NULL
        GROUP BY dimensions, currency
      ), charges AS (
        SELECT scope, dimensions,
          COALESCE(jsonb_agg(jsonb_build_object('currency', currency, 'scale', scale(reported),
            'units', COALESCE(NULLIF(ltrim(replace(reported::text,'.',''),'0'), ''), '0')) ORDER BY currency)
            FILTER (WHERE reported IS NOT NULL AND currency_rank <= 16), '[]'::jsonb) AS "reportedCharges",
          COALESCE(jsonb_agg(jsonb_build_object('currency', currency, 'scale', scale(estimated),
            'units', COALESCE(NULLIF(ltrim(replace(estimated::text,'.',''),'0'), ''), '0')) ORDER BY currency)
            FILTER (WHERE estimated IS NOT NULL AND currency_rank <= 16), '[]'::jsonb) AS "estimatedCharges",
          count(*) > 16 AS "chargesTruncated"
        FROM (
          SELECT m.*, row_number() OVER (PARTITION BY scope, dimensions ORDER BY currency) AS currency_rank
          FROM (SELECT * FROM model_money UNION ALL SELECT * FROM data_money) m
          WHERE reported IS NOT NULL OR estimated IS NOT NULL
        ) ranked
        GROUP BY scope, dimensions
      ), ranked_models AS (
        SELECT m.*, COALESCE(c."reportedCharges", '[]'::jsonb) AS "reportedCharges",
          COALESCE(c."estimatedCharges", '[]'::jsonb) AS "estimatedCharges",
          COALESCE(c."chargesTruncated", false) AS "chargesTruncated",
          row_number() OVER (PARTITION BY m.scope ORDER BY frequency DESC, task, operation, provider, model) AS row_number
        FROM model_groups m LEFT JOIN charges c
          ON c.scope = m.scope AND c.dimensions = jsonb_build_array(task, operation, provider, model)
      ), model_reports AS (
        SELECT scope, jsonb_build_object(
          'rows', jsonb_agg(to_jsonb(m) - ARRAY['scope','frequency','row_number'] ORDER BY row_number)
            FILTER (WHERE row_number <= $8),
          'truncated', count(*) > $8) AS report
        FROM ranked_models m
        WHERE row_number <= $8 + 1
        GROUP BY scope
      ), query_receipts AS MATERIALIZED (
        SELECT q.* FROM public.discovery_query_receipt q
        WHERE q.workspace_id = $1::uuid AND (
          ($4::uuid IS NULL AND q.created_at >= $2::timestamptz AND q.created_at < $3::timestamptz)
          OR EXISTS (SELECT FROM bound_run r WHERE q.workspace_id = r.workspace_id AND q.run_id = r.id AND q.plan_id = r.plan_id)
        )
      ), source_providers AS (
        SELECT q.source_class, (array_agg(DISTINCT p.value ORDER BY p.value))[1:16] AS providers,
          count(DISTINCT p.value) > 16 AS truncated
        FROM query_receipts q
        CROSS JOIN LATERAL jsonb_array_elements_text(q.providers) p
        WHERE p.value ~ '^[a-z0-9][a-z0-9._-]{0,127}$'
        GROUP BY q.source_class
      ), source_groups AS (
        SELECT q.source_class AS "sourceClass", COALESCE(p.providers, ARRAY[]::text[]) AS providers,
          COALESCE(p.truncated, false) AS "providersTruncated", count(*)::text AS queries, sum(q.record_count)::text AS "recordCount",
          sum(q.accepted_count)::text AS "acceptedCount", sum(q.quarantined_count)::text AS "quarantinedCount",
          sum(q.rejected_count)::text AS "rejectedCount", sum(q.governance_denied_count)::text AS "governanceDeniedCount",
          sum(q.duplicate_count)::text AS "duplicateCount", sum(q.usage_quantity)::text AS "usageQuantity",
          -- This legacy field also contains tariff estimates. Zero can mean no quote.
          CASE WHEN bool_and(q.cost_cents > 0) THEN sum(q.cost_cents)::text END AS "recordedCostCents",
          count(m.query_key)::text AS "materializedQueries",
          CASE WHEN count(m.query_key) = count(*) THEN sum(m.mutation_created_count)::text END AS "createdCompanyMutations"
        FROM query_receipts q
        LEFT JOIN source_providers p ON p.source_class = q.source_class
        LEFT JOIN public.discovery_company_materialization_query_receipt m
          ON m.workspace_id = q.workspace_id AND m.run_id = q.run_id AND m.query_key = q.query_key
        GROUP BY q.source_class, p.providers, p.truncated
        ORDER BY q.source_class
        LIMIT $8 + 1
      ), ranked_sources AS (
        SELECT s.*, row_number() OVER (ORDER BY "sourceClass") AS row_number FROM source_groups s
      ), yield_groups AS (
        -- The writer stores zero when it cannot allocate a historical cost.
        -- A zero ledger row cannot therefore establish a free provider call.
        SELECT y.provider_key AS provider, count(*)::text AS queries, sum(y.record_count)::text AS "recordCount",
          sum(y.new_qualified_count)::text AS "newQualifiedCount",
          CASE WHEN bool_and(y.cost_microusd > 0) THEN sum(y.cost_microusd)::text END AS "observedCostMicrousd",
          CASE WHEN bool_and(y.cost_microusd > 0) AND sum(y.new_qualified_count) > 0
            THEN round(sum(y.cost_microusd) / sum(y.new_qualified_count), 6)::text END AS "costPerNewQualifiedMicrousd"
        FROM bound_run r
        JOIN public.source_yield_ledger y ON y.workspace_id = r.workspace_id AND y.run_id = r.id
        WHERE y.provider_key ~ '^[a-z0-9][a-z0-9._-]{0,127}$'
        GROUP BY y.provider_key
        ORDER BY y.provider_key
        LIMIT $8 + 1
      ), ranked_yields AS (
        SELECT y.*, row_number() OVER (ORDER BY provider) AS row_number FROM yield_groups y
      )
      SELECT jsonb_build_object(
        'pendingModelCalls', (SELECT count(*)::text FROM authorized_operations o
          WHERE o.kind = 'MODEL' AND NOT EXISTS (
            SELECT FROM public.ai_trace t WHERE t.workspace_id = o.workspace_id AND t.id = o.id
          )),
        'models', COALESCE((SELECT report FROM model_reports WHERE scope = 'workspace'),
          '{"rows":[],"truncated":false}'::jsonb),
        'run', jsonb_build_object('status', CASE WHEN $4::uuid IS NULL THEN 'not_requested'
          WHEN EXISTS (SELECT FROM bound_run) THEN 'bound' ELSE 'binding_unconfirmed' END,
          'models', (SELECT report FROM model_reports WHERE scope = 'run'),
          'sources', (SELECT jsonb_agg(to_jsonb(s) - 'row_number' ORDER BY row_number)
            FILTER (WHERE row_number <= $8) FROM ranked_sources s),
          'sourcesTruncated', (SELECT count(*) > $8 FROM ranked_sources),
          'sourceYields', (SELECT jsonb_agg(to_jsonb(y) - 'row_number' ORDER BY row_number)
            FILTER (WHERE row_number <= $8) FROM ranked_yields y),
          'sourceYieldsTruncated', (SELECT count(*) > $8 FROM ranked_yields),
          'dataOperations', (SELECT jsonb_agg((to_jsonb(d) - 'row_number') || jsonb_build_object(
              'reportedCharges', COALESCE(c."reportedCharges", '[]'::jsonb),
              'estimatedCharges', COALESCE(c."estimatedCharges", '[]'::jsonb),
              'chargesTruncated', COALESCE(c."chargesTruncated", false)) ORDER BY d.row_number)
            FROM data_groups d LEFT JOIN charges c
              ON c.scope = 'data' AND c.dimensions = jsonb_build_array(d.provider, d.action)
            WHERE d.row_number <= $8),
          'dataOperationsTruncated', EXISTS (SELECT FROM data_groups WHERE row_number > $8),
          'ambiguousModelTraces', (SELECT count(*)::text FROM evidence
            WHERE EXISTS (SELECT FROM bound_run) AND references_selected_run AND run_id IS NULL)
        )
      ) AS report`,
      [workspaceId, from.toISOString(), to.toISOString(), run?.engineRunId ?? null,
        run?.planId ?? null, run?.taskId ?? null, run?.taskRunId ?? null, LIMIT],
    );
    return row.report;
  });
}
