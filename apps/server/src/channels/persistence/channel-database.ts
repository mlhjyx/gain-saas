import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Pool, type PoolClient, type QueryResultRow } from 'pg';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { channelMigrations, readAppliedChannelMigrations } from './channel-schema.js';

export class ChannelDatabaseError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function channelDatabaseErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{2,64}$/.test(code) ? code : 'CHANNEL_STORAGE_UNAVAILABLE';
}

export function createChannelPool(connectionString: string, applicationName: string, max = 4): Pool {
  return new Pool({
    connectionString,
    application_name: applicationName,
    max,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: applicationName === 'gainos-channel-migrate' ? 30_000 : 5_000,
  });
}

interface ChannelDatabaseIdentity {
  role_name: string;
  database_identity: string;
  other_product_schema: boolean;
  privileged: boolean;
}

export async function inspectChannelDatabase(executor: Pick<PoolClient, 'query'>): Promise<ChannelDatabaseIdentity> {
  const { rows: [identity] } = await executor.query<ChannelDatabaseIdentity>(`
    SELECT current_user::text AS role_name,
           concat_ws(':', db.datname, db.oid, inet_server_port(),
             extract(epoch FROM pg_postmaster_start_time())) AS database_identity,
           (to_regclass('public._prisma_migrations') IS NOT NULL
             OR to_regclass('public.channel_hub_schema_migrations') IS NOT NULL
             OR to_regclass('public.workspace_bindings') IS NOT NULL) AS other_product_schema,
           (current_user <> session_user
             OR pg_has_role(login_role.oid, db.datdba, 'MEMBER')
             OR has_database_privilege(login_role.oid, db.oid, 'CREATE')
             OR EXISTS (
               SELECT 1 FROM pg_catalog.pg_namespace AS namespace
               WHERE namespace.nspname IN ('public', 'channels')
                 AND has_schema_privilege(login_role.oid, namespace.oid, 'CREATE')
             )
             OR EXISTS (
               SELECT 1 FROM pg_catalog.pg_roles AS granted
               WHERE pg_has_role(login_role.oid, granted.oid, 'MEMBER')
                 AND (granted.rolsuper OR granted.rolbypassrls OR granted.rolcreatedb
                   OR granted.rolcreaterole OR granted.rolreplication
                   OR granted.rolname IN ('pg_read_all_data', 'pg_write_all_data', 'pg_read_server_files',
                     'pg_write_server_files', 'pg_execute_server_program'))
             )) AS privileged
      FROM pg_catalog.pg_database AS db
      JOIN pg_catalog.pg_roles AS login_role ON login_role.rolname = current_user
     WHERE db.datname = current_database()
  `);
  if (!identity || identity.other_product_schema) {
    throw new ChannelDatabaseError('CHANNEL_DATABASE_MUST_BE_DEDICATED');
  }
  return identity;
}

export async function requireChannelRuntimeRole(executor: Pick<PoolClient, 'query'>) {
  const identity = await inspectChannelDatabase(executor);
  if (identity.privileged) {
    throw new ChannelDatabaseError('CHANNEL_DATABASE_RUNTIME_ROLE_INVALID');
  }
  return identity;
}

export async function runChannelTransaction<T>(pool: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}

export interface ChannelSchemaStatus {
  state: 'not_configured' | 'unmigrated' | 'incompatible' | 'unreachable' | 'ready';
  version: number | null;
  expectedVersion: number;
}

@Injectable()
export class ChannelDatabase implements OnModuleDestroy {
  private readonly pool: Pool | undefined;
  private verification?: Promise<void>;
  private readonly appliedMigrationCache = new Map<number, { applied: boolean; checkedAt: number }>();
  private readonly logger = new Logger(ChannelDatabase.name);

  constructor(@Inject(CHANNEL_CONFIG) config: Pick<ChannelConfig, 'CHANNEL_DATABASE_URL'>) {
    if (config.CHANNEL_DATABASE_URL) {
      this.pool = createChannelPool(config.CHANNEL_DATABASE_URL, 'gainos-channel-runtime');
      this.pool.on('error', (error) => this.logger.warn('渠道数据库连接中断 ' + channelDatabaseErrorCode(error)));
    }
  }

  get configured(): boolean {
    return this.pool !== undefined;
  }

  async query<Row extends QueryResultRow>(sql: string, params: unknown[] = []) {
    return (await this.readyPool()).query<Row>(sql, params);
  }

  async transaction<T>(run: (client: PoolClient) => Promise<T>): Promise<T> {
    return runChannelTransaction(await this.readyPool(), run);
  }

  /**
   * 检查指定迁移版本是否已应用，供滚动发布/双版本混跑期间按能力降级。
   * 已确认存在的版本永久缓存；未就绪的版本按 30 秒短期缓存避免重复查询。
   * 若已在事务内则复用当前 PoolClient；瞬态数据库错误直接抛出，不静默降级为未迁移。
   */
  async hasMigration(version: number, client?: Pick<PoolClient, 'query'>): Promise<boolean> {
    if (!this.pool && !client) return false;
    const cached = this.appliedMigrationCache.get(version);
    if (cached && (cached.applied || Date.now() - cached.checkedAt < 30_000)) {
      return cached.applied;
    }
    try {
      const executor = client ?? (await this.readyPool());
      const applied = await readAppliedChannelMigrations(executor);
      const ok = applied.has(version);
      this.appliedMigrationCache.set(version, { applied: ok, checkedAt: Date.now() });
      return ok;
    } catch (error) {
      const code = channelDatabaseErrorCode(error);
      if (code === '42P01' || code === '3F000') {
        this.appliedMigrationCache.set(version, { applied: false, checkedAt: Date.now() });
        return false;
      }
      throw error;
    }
  }

  async schemaStatus(): Promise<ChannelSchemaStatus> {
    const expectedVersion = channelMigrations.at(-1)!.version;
    const pool = this.pool;
    if (!pool) return { state: 'not_configured', version: null, expectedVersion };
    try {
      await requireChannelRuntimeRole(pool);
      const applied = await readAppliedChannelMigrations(pool);
      const version = applied.size ? Math.max(...applied.keys()) : null;
      if (channelMigrations.some(({ version, checksum }) => applied.has(version) && applied.get(version) !== checksum)) {
        return { state: 'incompatible', version, expectedVersion };
      }
      const state = channelMigrations.every(({ version }) => applied.has(version)) ? 'ready' : 'unmigrated';
      return { state, version, expectedVersion };
    } catch (error) {
      const code = channelDatabaseErrorCode(error);
      if (code === '42P01' || code === '3F000') return { state: 'unmigrated', version: null, expectedVersion };
      this.logger.warn('渠道库就绪核验失败 ' + code);
      return { state: 'unreachable', version: null, expectedVersion };
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  private async readyPool(): Promise<Pool> {
    const pool = this.pool;
    if (!pool) throw new ChannelDatabaseError('CHANNEL_DATABASE_NOT_CONFIGURED');
    this.verification ??= this.verify(pool).catch((error: unknown) => {
      this.verification = undefined;
      throw error;
    });
    await this.verification;
    return pool;
  }

  private async verify(pool: Pool): Promise<void> {
    await requireChannelRuntimeRole(pool);
    const applied = await readAppliedChannelMigrations(pool);
    // Existing publishing records stay readable while a later operational migration is pending.
    const { version, checksum } = channelMigrations[0];
    if (applied.get(version) !== checksum) {
      throw new ChannelDatabaseError('CHANNEL_DATABASE_SCHEMA_INCOMPATIBLE');
    }
  }
}
