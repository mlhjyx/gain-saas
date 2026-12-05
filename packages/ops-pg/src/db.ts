/**
 * 运营域对引擎 PostgreSQL 的访问层——自获客中台(acquisition-admin)server/src/db.ts
 * 原样移植(SD9:服务端集成资产照搬),仅做包化与最小适配。
 *
 * 安全边界:
 * - appPool(app_user):RLS 生效。平台表(无 RLS)直查;租户表必须走 withWorkspace。
 * - ownerPool(迁移 owner):只执行预置只读查询和白名单写语句。
 * - schema 探针 fail-closed:探针未通过时,写端点整体拒绝。
 */
import { createHash } from 'node:crypto';
import { Pool, type PoolClient, type QueryConfig, type QueryResultRow } from 'pg';
import { OPS_WRITES, WriteNotAllowedError, type OpsWriteId } from './whitelist.js';

export type Row = QueryResultRow;

export interface OpsPgConfig {
  readonly APP_DATABASE_URL: string;
  readonly OWNER_DATABASE_URL?: string;
  readonly onWriteRejected: (event: OwnerWriteRejection) => Promise<void>;
}

export interface OwnerWriteRejection {
  readonly actorId: string;
  readonly statement: string;
  readonly attemptedAt: string;
}

const ACTOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 包含跨租户汇总，须使用属主权限；只有这些固定 SQL 可进入属主只读事务。 */
const OWNER_READS = {
  'outbox.dead_overview': "SELECT count(*)::text n FROM outbox_delivery WHERE status = 'DEAD'",
  'outbox.dead_alerts': "SELECT count(*)::int AS n FROM outbox_delivery WHERE status = 'DEAD'",
  'contact_enrichment.provider_health': `SELECT provider_key,
      count(*)::int AS total,
      count(*) FILTER (WHERE outcome = 'error')::int AS errors,
      count(*) FILTER (WHERE error_code = 'rate_limited')::int AS rate_limited
    FROM contact_enrichment_attempt
    WHERE attempted_at > now() - interval '24 hours'
    GROUP BY provider_key`,
  'workspace.reconcile': 'SELECT id::text, name, created_at FROM workspace ORDER BY created_at ASC',
} as const;

export class SchemaDriftError extends Error {
  readonly code = 'SCHEMA_DRIFT';
  constructor(public readonly missing: string[]) {
    super(`数据库 schema 与运营域预期不符:${missing.join('；')}`);
  }
}

/** 运营域依赖的引擎表与列。探针失败时写端点整体拒绝(fail-closed)。 */
export const EXPECTED_SCHEMA: Record<string, string[]> = {
  monitored_source: ['id', 'provider_key', 'source_key', 'label', 'config', 'sector_tags', 'region', 'series_key', 'status', 'cadence', 'last_fetch_at', 'next_fetch_at', 'created_at', 'updated_at'],
  data_provider: ['id', 'key', 'class', 'status', 'cost_per_call_cents', 'config', 'created_at'],
  source_fetch: ['id', 'source_id', 'status', 'total', 'added', 'updated', 'removed', 'unchanged', 'cost_cents', 'parser_version', 'error', 'started_at', 'finished_at'],
  source_entity: ['id', 'source_id', 'external_id', 'entity_kind', 'name', 'domain', 'country', 'cleaned', 'content_hash', 'first_seen_at', 'last_seen_at', 'withdrawn_at', 'miss_count'],
  source_entity_change: ['id', 'source_id', 'fetch_id', 'external_id', 'change_type', 'detail', 'created_at'],
  discovery_run: ['id', 'workspace_id', 'plan_id', 'icp_id', 'status', 'stats', 'created_at', 'completed_at'],
  lead: ['id', 'workspace_id', 'icp_id', 'canonical_company_id', 'status', 'fit_verdict', 'fit_reasons', 'queue', 'total_score', 'scores', 'score_detail', 'scored_at', 'created_at'],
  canonical_company: ['id', 'workspace_id', 'name', 'domain', 'country', 'status', 'dedupe_key'],
  outbox_event: ['id', 'event_id', 'workspace_id', 'event_type', 'payload', 'occurred_at', 'published_at', 'parked_at'],
  outbox_delivery: ['id', 'workspace_id', 'event_id', 'sink', 'status', 'attempts', 'last_error', 'next_attempt_at', 'delivered_at', 'acked_at', 'created_at'],
  workspace: ['id', 'name', 'created_at'],
  sanctions_source: ['key', 'label', 'status', 'publish_date', 'record_count', 'last_refreshed_at', 'last_fetch_status'],
  runtime_process_lease: ['role', 'state', 'task_queue', 'started_at', 'last_seen_at', 'stopped_at'],
  ai_trace: ['id', 'workspace_id', 'task', 'op', 'provider', 'model', 'status', 'error_message', 'latency_ms', 'input_tokens', 'output_tokens', 'cost_usd', 'created_at'],
};

export interface ProbeResult {
  ok: boolean;
  missing: string[];
  checkedAt: string;
}

/** 探针核心(纯函数,单测覆盖):按 information_schema 行比对期望表/列。 */
export function diffSchema(
  rows: ReadonlyArray<{ table_name: string; column_name: string }>,
  expected: Record<string, readonly string[]> = EXPECTED_SCHEMA,
): string[] {
  const have = new Set(rows.map((r) => `${r.table_name}.${r.column_name}`));
  const missing: string[] = [];
  for (const [table, cols] of Object.entries(expected)) {
    if (!rows.some((r) => r.table_name === table)) {
      missing.push(`缺表 ${table}`);
    } else {
      for (const col of cols) if (!have.has(`${table}.${col}`)) missing.push(`${table} 缺列 ${col}`);
    }
  }
  return missing;
}

export class OpsPg {
  private readonly appPool: Pool;
  readonly #ownerPool: Pool | null;
  readonly #onWriteRejected: OpsPgConfig['onWriteRejected'];
  private probeResult: ProbeResult | null = null;

  constructor(config: OpsPgConfig) {
    this.appPool = new Pool({ connectionString: config.APP_DATABASE_URL, max: 8, connectionTimeoutMillis: 4000 });
    this.#ownerPool = config.OWNER_DATABASE_URL
      ? new Pool({ connectionString: config.OWNER_DATABASE_URL, max: 2, connectionTimeoutMillis: 4000 })
      : null;
    this.#onWriteRejected = config.onWriteRejected;
  }

  get hasOwnerPool(): boolean {
    return this.#ownerPool !== null;
  }

  get probe(): ProbeResult | null {
    return this.probeResult;
  }

  async start(): Promise<ProbeResult> {
    const { rows } = await this.appPool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
      [Object.keys(EXPECTED_SCHEMA)],
    );
    const missing = diffSchema(rows);
    this.probeResult = { ok: missing.length === 0, missing, checkedAt: new Date().toISOString() };
    return this.probeResult;
  }

  assertWritable(): void {
    if (!this.probeResult?.ok) {
      throw new SchemaDriftError(this.probeResult?.missing ?? ['探针未运行']);
    }
  }

  async query<T extends Row = Row>(sql: string, params: unknown[] = []): Promise<T[]> {
    const { rows } = await this.appPool.query<T>(sql, params as never[]);
    return rows;
  }

  /** 租户表(RLS)读取:事务内绑定 workspace。 */
  async withWorkspace<T>(workspaceId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.appPool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query('SELECT set_config($1, $2, true)', ['app.current_workspace_id', workspaceId]);
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  async health(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const t0 = Date.now();
    try {
      await this.appPool.query('SELECT 1');
      return { ok: true, latencyMs: Date.now() - t0 };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async ownerRead<T extends Row = Row>(id: keyof typeof OWNER_READS): Promise<T[]> {
    if (!Object.hasOwn(OWNER_READS, id)) throw new Error('属主读查询未登记');
    if (!this.#ownerPool) throw new Error('OWNER_DATABASE_URL 未配置,该操作不可用');
    const client = await this.#ownerPool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      // 未命名扩展查询只允许一条语句，可经 PgBouncer 事务池执行。
      const query: QueryConfig & { queryMode: 'extended' } = {
        text: OWNER_READS[id],
        queryMode: 'extended',
      };
      const { rows } = await client.query<T>(query);
      await client.query('COMMIT');
      client.release();
      return rows;
    } catch (error) {
      // 发生错误时丢弃连接，避免把事务状态带给下一次属主调用。
      client.release(true);
      throw error;
    }
  }

  async ownerWrite<T extends Row = Row>(id: OpsWriteId, params: unknown[], actorId: string): Promise<T[]> {
    const entry = OPS_WRITES.get(id);
    const validActor = typeof actorId === 'string' && ACTOR_ID.test(actorId);
    if (!entry || !validActor) {
      const statement = entry
        ? id
        : `sha256:${createHash('sha256').update(typeof id === 'string' ? id : '').digest('hex')}`;
      try {
        await this.#onWriteRejected({
          actorId: validActor ? actorId : 'unknown',
          statement,
          attemptedAt: new Date().toISOString(),
        });
      } catch {
        // 审计回调异常时仍返回标准拒绝错误。
      }
      throw new WriteNotAllowedError();
    }
    this.assertWritable();
    if (!this.#ownerPool) throw new Error('OWNER_DATABASE_URL 未配置,该操作不可用');
    if (!entry.lockSql) {
      const { rows } = await this.#ownerPool.query<T>(entry.sql, params);
      return rows;
    }

    const client = await this.#ownerPool.connect();
    try {
      // 加锁可能等待采集事务提交。写语句使用加锁完成后的新快照。
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      const locked = await client.query(entry.lockSql, [params[0]]);
      const rows = locked.rowCount ? (await client.query<T>(entry.sql, params)).rows : [];
      await client.query('COMMIT');
      client.release();
      return rows;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release(true);
      throw error;
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([this.appPool.end(), this.#ownerPool?.end()]);
  }
}
