/** 属主写入口只接受登记 ID，实际执行的 SQL 统一在这里定义。 */
export interface WhitelistEntry {
  readonly sql: string;
  readonly purpose: string;
  /** 与写语句在同一事务执行，使用写语句的第一个参数。 */
  readonly lockSql?: string;
}

export class WriteNotAllowedError extends Error {
  readonly code = 'WRITE_NOT_ALLOWED';

  constructor() {
    super('属主写操作需要已登记的语句 ID 和有效的运营操作员 ID');
  }
}

class WriteWhitelist {
  readonly #entries: ReadonlyMap<string, WhitelistEntry>;

  constructor(entries: Record<string, WhitelistEntry>) {
    this.#entries = new Map(
      Object.entries(entries).map(([id, entry]) => [id, Object.freeze(entry)]),
    );
  }

  get(id: string): WhitelistEntry | undefined {
    return this.#entries.get(id);
  }
}

const sourceReturning = `RETURNING id::text, provider_key, source_key, label, config, sector_tags,
            region, series_key, status, cadence, next_fetch_at, created_at, updated_at`;

function sourceDeletion(confirmed: boolean) {
  return {
    lockSql: 'SELECT id FROM monitored_source WHERE id = $1 FOR UPDATE',
    sql: `DELETE FROM monitored_source s
          WHERE s.id = $1${confirmed ? ' AND s.source_key = $2 AND s.updated_at = $3::timestamptz' : ''}
            AND NOT EXISTS (SELECT 1 FROM source_fetch f WHERE f.source_id = s.id)
            AND NOT EXISTS (SELECT 1 FROM source_entity e WHERE e.source_id = s.id)
            AND NOT EXISTS (SELECT 1 FROM source_entity_change c WHERE c.source_id = s.id)
          RETURNING s.id::text, s.source_key, s.status`,
  };
}

const entries = {
  'data_provider.status': {
    sql: 'UPDATE data_provider SET status = $2 WHERE key = $1 RETURNING key, status',
    purpose: '切换数据供应商的运行时启停开关',
  },
  'monitored_source.create': {
    sql: `INSERT INTO monitored_source
            (id, provider_key, source_key, label, config, sector_tags, region, series_key, status, cadence, next_fetch_at, created_at, updated_at)
          VALUES ($1::uuid, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, 'ACTIVE', $9::jsonb, $10, now(), now())
          ${sourceReturning}`,
    purpose: '新建监控源及其采集配置',
  },
  'monitored_source.update': {
    // JSON 对象中缺失的键保留原值。可空字段显式传 null 时写入 SQL NULL。
    sql: `UPDATE monitored_source
          SET label = CASE WHEN $2::jsonb ? 'label' THEN $2::jsonb->>'label' ELSE label END,
              config = CASE WHEN $2::jsonb ? 'config' THEN $2::jsonb->'config' ELSE config END,
              sector_tags = CASE WHEN $2::jsonb ? 'sector_tags' THEN NULLIF($2::jsonb->'sector_tags', 'null'::jsonb) ELSE sector_tags END,
              region = CASE WHEN $2::jsonb ? 'region' THEN $2::jsonb->>'region' ELSE region END,
              series_key = CASE WHEN $2::jsonb ? 'series_key' THEN $2::jsonb->>'series_key' ELSE series_key END,
              cadence = CASE WHEN $2::jsonb ? 'cadence' THEN NULLIF($2::jsonb->'cadence', 'null'::jsonb) ELSE cadence END,
              updated_at = now()
          WHERE id = $1
            AND jsonb_typeof($2::jsonb) = 'object'
            AND (NOT ($2::jsonb ? 'config') OR jsonb_typeof($2::jsonb->'config') = 'object')
          ${sourceReturning}`,
    purpose: '按需修改监控源的标签、配置、标签分类、地区、系列和采集节奏',
  },
  'monitored_source.status': {
    sql: 'UPDATE monitored_source SET status = $2, updated_at = now() WHERE id = $1 RETURNING id::text, source_key, status',
    purpose: '启用、暂停或归档监控源',
  },
  'monitored_source.delete': {
    ...sourceDeletion(false),
    purpose: '锁定监控源后，仅在无抓取、实体和变更记录时删除',
  },
  'monitored_source.delete.confirmed': {
    ...sourceDeletion(true),
    purpose: '在同一监控源锁内追加核对已确认的标识和更新时间',
  },
} as const satisfies Record<string, WhitelistEntry>;

export type OpsWriteId = keyof typeof entries;
export const OPS_WRITES = new WriteWhitelist(entries);
