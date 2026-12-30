import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { qualityEngine } from '../../apps/server/src/admin-bridge/quality-engine.ts';

const api = createRequire(new URL('../../apps/server/package.json', import.meta.url));
const { Client } = api('pg');
const { initdb, pg_ctl } = createRequire(api.resolve('embedded-postgres'))(
  '@embedded-postgres/' + process.platform + '-' + process.arch,
);

test('quality engine query preserves attribution, receipt granularity and missing evidence in a read-only transaction', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'quality-engine-pg-'));
  const command = (program, args) => execFileSync(program, args, {
    cwd: dir, env: { HOME: dir, LC_ALL: 'C' }, timeout: 20_000, stdio: 'pipe',
  });
  const owner = new Client({ host: dir, user: 'bootstrap', port: 5432, database: 'postgres', ssl: false, connectionTimeoutMillis: 5000 });
  const reader = new Client({ host: dir, user: 'app_user', port: 5432, database: 'postgres', ssl: false, connectionTimeoutMillis: 5000 });
  t.after(async () => {
    try {
      await Promise.all([reader.end(), owner.end()]);
    } finally {
      if (existsSync(join(dir, 'postmaster.pid'))) command(pg_ctl, ['-D', dir, '-m', 'fast', '-w', 'stop']);
      rmSync(dir, { recursive: true, force: true });
    }
  });
  command(initdb, ['-D', dir, '-U', 'bootstrap', '--auth-local=trust', '--auth-host=reject', '--no-sync', '--locale=C', '-E', 'UTF8']);
  command(pg_ctl, ['-D', dir, '-l', join(dir, 'startup.log'), '-w', 'start', '-o', '-F -k . -c listen_addresses=']);
  await owner.connect();
  const { rows } = await owner.query('SELECT inet_server_addr() IS NULL AS local, current_setting(\'listen_addresses\') = \'\' AS isolated');
  assert.deepEqual(rows, [{ local: true, isolated: true }]);
  // Engine schema columns and identities used by the report. Full paired
  // verification also exercises the deployed migrations and OpsPg.
  await owner.query(`
    CREATE ROLE app_user LOGIN;
    CREATE TABLE public.discovery_run (
      workspace_id uuid NOT NULL, id uuid NOT NULL, plan_id uuid NOT NULL,
      task_ref jsonb, execution_contract_version integer NOT NULL,
      PRIMARY KEY (workspace_id, id)
    );
    CREATE TABLE public.ai_trace (
      workspace_id uuid NOT NULL, id uuid PRIMARY KEY, task text NOT NULL, op text NOT NULL,
      provider text NOT NULL, model text NOT NULL, input_tokens integer, output_tokens integer,
      cost_usd double precision, created_at timestamp(3) NOT NULL, meta jsonb
    );
    CREATE TABLE public.usage_ledger (
      workspace_id uuid NOT NULL, ref_id text, ref_type text, resource_type text NOT NULL,
      cost_usd double precision, meta jsonb
    );
    CREATE TABLE public.discovery_query_receipt (
      workspace_id uuid NOT NULL, run_id uuid NOT NULL, plan_id uuid NOT NULL, query_key char(64) NOT NULL,
      source_class varchar(128) NOT NULL, providers jsonb NOT NULL,
      record_count bigint NOT NULL, accepted_count bigint NOT NULL, rejected_count bigint NOT NULL,
      quarantined_count bigint NOT NULL, duplicate_count bigint NOT NULL, governance_denied_count bigint NOT NULL,
      usage_quantity bigint NOT NULL, cost_cents bigint NOT NULL,
      created_at timestamptz NOT NULL DEFAULT '2026-05-01T00:00:00Z',
      PRIMARY KEY (workspace_id, run_id, query_key)
    );
    CREATE TABLE public.discovery_company_materialization_query_receipt (
      workspace_id uuid NOT NULL, run_id uuid NOT NULL, query_key char(64) NOT NULL, mutation_created_count bigint NOT NULL,
      PRIMARY KEY (workspace_id, run_id, query_key)
    );
    CREATE TABLE public.discovery_v3_operation (
      workspace_id uuid NOT NULL, id uuid NOT NULL, run_id uuid NOT NULL, provider varchar(120) NOT NULL,
      action varchar(128) NOT NULL, method varchar(64) NOT NULL, kind varchar(12) NOT NULL,
      send_authorized_at timestamptz(3), cost jsonb,
      PRIMARY KEY (workspace_id, id)
    );
    CREATE TABLE public.source_yield_ledger (
      workspace_id uuid NOT NULL, run_id uuid NOT NULL, query_key char(64) NOT NULL, provider_key varchar(128) NOT NULL,
      record_count bigint NOT NULL, new_qualified_count bigint NOT NULL, cost_microusd bigint NOT NULL,
      PRIMARY KEY (workspace_id, run_id, provider_key, query_key)
    );
  `);
  for (const table of [
    'discovery_run', 'ai_trace', 'usage_ledger', 'discovery_query_receipt',
    'discovery_company_materialization_query_receipt', 'source_yield_ledger', 'discovery_v3_operation',
  ]) {
    await owner.query(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;
      CREATE POLICY isolation ON public.${table} USING (workspace_id = current_setting('app.current_workspace_id', true)::uuid);
      GRANT SELECT ON TABLE public.${table} TO app_user`);
  }
  await reader.connect();
  // Verify the UTC comparison while the database connection uses another zone.
  await reader.query("SET timezone = 'Pacific/Auckland'");
  const engine = { db: { async withWorkspace(scope, callback) {
    await reader.query('BEGIN READ ONLY');
    try {
      await reader.query("SELECT set_config('app.current_workspace_id', $1, true)", [scope]);
      const result = await callback(reader);
      await reader.query('COMMIT');
      return result;
    } catch (error) {
      await reader.query('ROLLBACK');
      throw error;
    }
  } } };

  const workspace = randomUUID(), foreign = randomUUID();
  const run = { taskId: randomUUID(), taskRunId: randomUUID(), engineRunId: randomUUID(), planId: randomUUID() };
  const otherRun = randomUUID();
  const from = new Date('2026-05-01T00:00:00Z');
  const to = new Date('2026-05-02T00:00:00Z');
  const report = (scope = workspace, selection = run) => qualityEngine(engine, scope, from, to, selection);
  const trace = async (ws, model, tokens, cost, createdAt = '2026-05-01T00:00:00') => {
    const id = randomUUID();
    await owner.query(`INSERT INTO public.ai_trace VALUES
      ($1,$2,'discovery.qualify_fit','generateText','mock',$3,$4,30,$5,$6,NULL)`,
      [ws, id, model, tokens, cost, createdAt]);
    return id;
  };
  const ledger = (ws, traceId, runId, cost, costSource, unproven = false) =>
    owner.query(`INSERT INTO public.usage_ledger VALUES ($1,$2,'ai_trace','ai_tokens',$3,$4)`, [
      ws, traceId, cost, { runId, costSource, ...(unproven ? { modelIdentityUnproven: true } : {}) },
    ]);
  const first = 'a'.repeat(64), second = 'b'.repeat(64);
  await owner.query('INSERT INTO public.discovery_run VALUES ($1,$2,$3,$4,3)', [
    workspace, run.engineRunId, run.planId, { ...run, workspaceId: workspace },
  ]);
  const reported = await trace(workspace, 'reported', 12, 0.0001234);
  await ledger(workspace, reported, run.engineRunId, 0.0001234, 'provider');
  await ledger(workspace, reported, run.engineRunId, 0.0001234, 'provider');
  await ledger(foreign, reported, otherRun, 2, 'token_estimate');
  const estimate = await trace(workspace, 'estimate', 100, 0.3, '2026-05-02T00:00:00');
  await ledger(workspace, estimate, run.engineRunId, 0.3, 'token_estimate');
  const wrongRun = await trace(workspace, 'other-run', 75, 0.99);
  await ledger(workspace, wrongRun, otherRun, 0.99, 'provider');
  const unknown = await trace(workspace, 'requested-only', null, null);
  await ledger(workspace, unknown, run.engineRunId, null, undefined, true);
  await trace(workspace, 'legacy', 10, 0.2);
  const conflict = await trace(workspace, 'conflict', 10, 0.1);
  await ledger(workspace, conflict, run.engineRunId, 0.1, 'provider');
  await ledger(workspace, conflict, otherRun, 0.1, 'token_estimate');
  const unscoped = await trace(foreign, 'private-model', 50, 99);
  await ledger(foreign, unscoped, run.engineRunId, 99, 'provider');
  await owner.query(`INSERT INTO public.discovery_query_receipt VALUES
    ($1,$2,$3,$4,'registry','["mock","alternate"]',10,6,1,1,2,2,6,100),
    ($1,$2,$3,$5,'registry','["mock"]',3,1,0,0,2,0,1,200),
    ($6,$2,$3,$4,'other-tenant','["mock"]',100,100,0,0,0,0,100,9999)`, [
    workspace, run.engineRunId, run.planId, first, second, foreign,
  ]);
  await owner.query(`INSERT INTO public.discovery_company_materialization_query_receipt
    VALUES ($1,$2,$3,5)`, [workspace, run.engineRunId, first]);
  await owner.query(`INSERT INTO public.source_yield_ledger VALUES
    ($1,$2,$3,'mock',10,2,1000000), ($1,$2,$4,'mock',3,1,2000000),
    ($1,$2,$3,'alternate',10,0,0), ($1,$2,$4,'alternate',3,1,200000),
    ($5,$2,$3,'private',100,99,10000000)`, [workspace, run.engineRunId, first, second, foreign]);

  const fx = await trace(workspace, 'quoted-in-yuan', 4, null);
  const tariff = await trace(workspace, 'tariff', 5, 0.31);
  const free = await trace(workspace, 'confirmed-free', 5, 0);
  const malformed = await trace(workspace, 'bad-amount', 5, null);
  const writeV3Cost = async (traceId, costSource, currency, amountMicros) => {
    const metadata = { executionContractVersion: 3, operationId: traceId, runId: run.engineRunId,
      costSource, ...(currency ? { currency, amountMicros } : {}) };
    const usd = currency === 'USD' ? amountMicros / 1_000_000 : null;
    await owner.query('UPDATE public.ai_trace SET meta = $1, cost_usd = $2 WHERE id = $3', [metadata, usd, traceId]);
    await owner.query(`DELETE FROM public.usage_ledger WHERE workspace_id = $1 AND ref_id = $2`, [workspace, traceId]);
    await owner.query(`INSERT INTO public.usage_ledger VALUES ($1,$2,'ai_trace','ai_tokens',$3,$4)`,
      [workspace, traceId, usd, metadata]);
  };
  await writeV3Cost(fx, 'unknown', null, null);
  await writeV3Cost(tariff, 'tariff_estimate', 'USD', 310000);
  await writeV3Cost(free, 'confirmed_zero', 'USD', 0);
  await writeV3Cost(malformed, 'provider', 'CNY', 'unparseable');
  const tool = (ws, provider, action, kind, method, authorized, cost) => owner.query(
    `INSERT INTO public.discovery_v3_operation VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [ws, randomUUID(), run.engineRunId, provider, action, method, kind, authorized ? from : null, cost]);
  await tool(workspace, 'catalog', 'registry.search', 'TOOL', 'fetch', true,
    { basis: 'PROVIDER_REPORTED', currency: 'CNY', amountMicros: 125001 });
  await tool(workspace, 'catalog', 'registry.search', 'TOOL', 'fetch', true,
    { basis: 'ESTIMATED', currency: 'USD', amountMicros: 1020 });
  await tool(workspace, 'catalog', 'registry.search', 'TOOL', 'fetch', true, { basis: 'UNKNOWN' });
  await tool(workspace, 'catalog', 'registry.search', 'TOOL', 'fetch', true,
    { basis: 'CONFIRMED_ZERO', currency: 'CNY', amountMicros: 0 });
  await tool(workspace, 'catalog', 'registry.search', 'TOOL', 'fetch', false, null);
  await tool(workspace, 'catalog', 'registry.search', 'TOOL', 'local-query', true, null);
  await tool(foreign, 'private', 'registry.search', 'TOOL', 'fetch', true, null);

  await tool(workspace, 'pending', 'qualify', 'MODEL', 'generateText', true, null);
  await tool(foreign, 'private', 'qualify', 'MODEL', 'generateText', true, null);
  const firstRead = await report();
  assert.equal(firstRead.pendingModelCalls, '1');
  assert.equal(firstRead.run.status, 'bound');
  assert.equal(firstRead.run.ambiguousModelTraces, '1');
  const workspaceRows = new Map(firstRead.models.rows.map(row => [row.model, row]));
  const runRows = new Map(firstRead.run.models.rows.map(row => [row.model, row]));
  assert.deepEqual(new Set(runRows.keys()), new Set(['reported', null, 'estimate', 'quoted-in-yuan', 'tariff', 'confirmed-free', 'bad-amount']));
  assert.equal(workspaceRows.has('estimate'), false);
  assert.equal(workspaceRows.has('private-model'), false);
  assert.equal(workspaceRows.get('other-run').providerReportedUsd, '0.99');
  assert.equal(workspaceRows.get('legacy').unclassifiedUsd, '0.2');
  assert.equal(workspaceRows.get('conflict').missingCostCalls, '1');
  assert.equal(runRows.get('reported').calls, '1');
  assert.equal(runRows.get('reported').inputTokens, '12');
  assert.equal(runRows.get('reported').providerReportedUsd, '0.0001234');
  assert.equal(runRows.get('estimate').estimatedUsd, '0.3');
  assert.equal(runRows.get('estimate').providerReportedUsd, null);
  assert.equal(runRows.get('tariff').estimatedUsd, '0.31');
  assert.deepEqual(runRows.get('tariff').estimatedCharges, [{ currency: 'USD', units: '31', scale: 2 }]);
  assert.equal(runRows.get('quoted-in-yuan').missingCostCalls, '1');
  assert.equal(runRows.get('confirmed-free').providerReportedUsd, '0');
  assert.equal(runRows.get('confirmed-free').confirmedZeroCalls, '1');
  assert.equal(runRows.get('bad-amount').missingCostCalls, '1');
  assert.deepEqual(firstRead.run.dataOperations, [{
    provider: 'catalog', action: 'registry.search', operations: '4', confirmedZeroOperations: '1', missingCostOperations: '1',
    reportedCharges: [{ currency: 'CNY', units: '125001', scale: 6 }],
    estimatedCharges: [{ currency: 'USD', units: '102', scale: 5 }], chargesTruncated: false,
  }]);
  assert.equal(runRows.get(null).inputTokens, null);
  assert.equal(runRows.get(null).missingInputTokens, '1');
  assert.equal(runRows.get(null).unprovenModelCalls, '1');
  assert.deepEqual(firstRead.run.sources, [{
    sourceClass: 'registry', providers: ['alternate', 'mock'], providersTruncated: false, queries: '2',
    recordCount: '13', acceptedCount: '7', rejectedCount: '1', quarantinedCount: '1',
    duplicateCount: '4', governanceDeniedCount: '2', usageQuantity: '7', recordedCostCents: '300',
    materializedQueries: '1', createdCompanyMutations: null,
  }]);
  assert.deepEqual(firstRead.run.sourceYields, [{
    provider: 'alternate', queries: '2', recordCount: '13', newQualifiedCount: '1',
    observedCostMicrousd: null, costPerNewQualifiedMicrousd: null,
  }, {
    provider: 'mock', queries: '2', recordCount: '13', newQualifiedCount: '3',
    observedCostMicrousd: '3000000', costPerNewQualifiedMicrousd: '1000000.000000',
  }]);

  // A later materialization updates readiness without multiplying receipt or trace rows.
  await owner.query(`INSERT INTO public.discovery_company_materialization_query_receipt VALUES ($1,$2,$3,1)`,
    [workspace, run.engineRunId, second]);
  const after = await report();
  assert.equal(after.run.sources[0].createdCompanyMutations, '6');
  assert.equal(after.run.sources[0].recordedCostCents, '300');
  assert.deepEqual(after.run.models, firstRead.run.models);
  // Replay the same operation's changed receipt without allocating another trace.
  await writeV3Cost(fx, 'future_cost_basis', 'CNY', 125001);
  const unknownBasis = (await report()).run.models.rows.find(row=>row.model==='quoted-in-yuan');
  assert.equal(unknownBasis.missingCostCalls,'1');
  assert.deepEqual(unknownBasis.reportedCharges,[]);
  assert.deepEqual(unknownBasis.estimatedCharges,[]);
  await writeV3Cost(fx, 'provider', 'CNY', 125001);
  const late = await report();
  const lateModel = late.run.models.rows.find(row => row.model === 'quoted-in-yuan');
  assert.equal(lateModel.calls, '1');
  assert.equal(lateModel.providerReportedUsd, null);
  assert.equal(lateModel.missingCostCalls, '0');
  assert.deepEqual(lateModel.reportedCharges, [{ currency: 'CNY', units: '125001', scale: 6 }]);
  const period = (await report(workspace, null)).run;
  assert.equal(period.status, 'not_requested');
  assert.equal(period.sources[0].recordCount, '13');
  assert.deepEqual(period.dataOperations, late.run.dataOperations);
  const later = await qualityEngine(engine, workspace, to, new Date(+to + 86400000), null);
  assert.equal(later.run.sources, null);
  assert.equal(later.run.dataOperations, null);
  await owner.query('UPDATE public.discovery_query_receipt SET cost_cents=0 WHERE workspace_id=$1 AND query_key=$2',
    [workspace,first]);
  assert.equal((await report()).run.sources[0].recordedCostCents,null);
  assert.equal(later.pendingModelCalls,'0');
  await owner.query("UPDATE public.discovery_run SET task_ref = jsonb_set(task_ref,'{taskId}',to_jsonb(upper(task_ref->>'taskId'))) WHERE workspace_id=$1",[workspace]);
  assert.equal((await report()).run.status,'bound');
  for (const [scope, attempted] of [
    [workspace, { ...run, taskRunId: randomUUID() }],
    [workspace, { ...run, planId: randomUUID() }],
    [workspace, { ...run, taskId: randomUUID() }],
    [foreign, run],
  ]) {
    const confirmed = await report(scope, attempted);
    assert.deepEqual(confirmed.run, {
      status: 'binding_unconfirmed', models: null, sources: null, sourcesTruncated: false,
      sourceYields: null, sourceYieldsTruncated: false, dataOperations: null, dataOperationsTruncated: false, ambiguousModelTraces: '0',
    });
  }
  await owner.query("UPDATE public.discovery_run SET task_ref = task_ref - 'workspaceId' WHERE workspace_id = $1", [workspace]);
  assert.equal((await report()).run.status, 'binding_unconfirmed');
});
