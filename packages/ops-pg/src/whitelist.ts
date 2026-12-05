/** 属主写入口只接受登记 ID，实际执行的 SQL 统一在这里定义。 */
export interface WhitelistEntry {
  readonly sql: string;
  readonly purpose: string;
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
          ${sourceReturning}`,
    purpose: '按需修改监控源的标签、配置、标签分类、地区、系列和采集节奏',
  },
  'monitored_source.status': {
    sql: 'UPDATE monitored_source SET status = $2, updated_at = now() WHERE id = $1 RETURNING id::text, source_key, status',
    purpose: '启用、暂停或归档监控源',
  },
  'monitored_source.delete': {
    sql: 'DELETE FROM monitored_source WHERE id = $1 RETURNING source_key',
    purpose: '删除运营端已检查无抓取和实体数据的监控源',
  },
} as const satisfies Record<string, WhitelistEntry>;

export type OpsWriteId = keyof typeof entries;
export const OPS_WRITES = new WriteWhitelist(entries);
