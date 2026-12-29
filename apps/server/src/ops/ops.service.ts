import type { ScheduleIdentity } from '../shared/admin-resources.js';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { FOLLOWUP_WORKSPACE_CLASSES, lockFollowupClass } from '../shared/followup-classification.js';
import { csvFilename, toCsv, type CsvColumn } from './ops-csv.js';
import { OpsDatabase } from './ops-database.service.js';
import { fetchEngineReadiness } from './ops-engine-readiness.js';
import { OpsExportThrottle } from './ops-export-throttle.js';
import { sanitizeSensitiveFields } from './ops-sensitive-fields.js';
import { OpsTemporalService, SCHEDULE_WORKFLOW_WHITELIST } from './ops-temporal.service.js';
import { DEFAULT_STORAGE_QUOTA } from '../tenant/workspace-context.controller.js';
import { RealtimeEventsService } from '../tenant/realtime-events.service.js';

type Row = Record<string, unknown>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const updateFollowupClassSchema = z.strictObject({
  class: z.enum(FOLLOWUP_WORKSPACE_CLASSES),
  expectedVersion: z.number().int().min(0).max(2_147_483_646),
  reasonCode: z.enum([
    'verified_business', 'verified_test', 'verified_demo', 'insufficient_evidence', 'correction',
  ]),
});

const positiveIntField = (min: number, max: number, label: string) =>
  z.union([z.number().int(), z.string().regex(/^\d+$/)]).transform((value, ctx) => {
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      ctx.addIssue({ code: 'custom', message: `${label} 必须在 ${min}..${max} 之间` });
      return z.NEVER;
    }
    return parsed;
  });

const positiveBigIntField = (min: bigint, max: bigint, label: string) =>
  z.union([z.number().int(), z.string().regex(/^\d+$/)]).transform((value, ctx) => {
    try {
      const parsed = BigInt(value);
      if (parsed < min || parsed > max) {
        ctx.addIssue({ code: 'custom', message: `${label} 必须在 ${min}..${max} 之间` });
        return z.NEVER;
      }
      return parsed;
    } catch {
      ctx.addIssue({ code: 'custom', message: `${label} 必须是正整数` });
      return z.NEVER;
    }
  });

const updateStorageQuotaSchema = z
  .object({
    maxDocumentsPerWorkspace: positiveIntField(1, 100_000, 'maxDocumentsPerWorkspace'),
    maxDocumentsPerCompany: positiveIntField(1, 50_000, 'maxDocumentsPerCompany'),
    maxBytesPerWorkspace: positiveBigIntField(1_048_576n, 1_099_511_627_776n, 'maxBytesPerWorkspace'),
    maxExportsPerDay: positiveIntField(1, 1_000, 'maxExportsPerDay').optional(),
  })
  .refine((v) => v.maxDocumentsPerCompany <= v.maxDocumentsPerWorkspace, {
    path: ['maxDocumentsPerCompany'],
    message: 'maxDocumentsPerCompany 不能大于 maxDocumentsPerWorkspace',
  });

const PROVIDER_STATUSES = new Set(['ENABLED', 'DISABLED']);
const SOURCE_STATUSES = new Set(['ACTIVE', 'PAUSED', 'ARCHIVED']);
const WEB_WATCH_PROVIDER = 'web_watch';
// 调度已退役。读接口显示运行状态，表内登记状态仍保留。
const SOURCE_OPERATING_STATUS = `CASE WHEN s.provider_key = '${WEB_WATCH_PROVIDER}' THEN 'RETIRED' ELSE s.status END`;
/** workspace 生命周期：ACTIVE 正常 / DISABLED 停用（可恢复）/ ARCHIVED 归档（仅运营可还原）。 */
const WORKSPACE_STATUSES = new Set(['ACTIVE', 'DISABLED', 'ARCHIVED']);
/** 导出单次行数上限（与各导出 SQL 的 LIMIT 一致），命中即视为截断。 */
const EXPORT_ROW_LIMIT = 5000;
type CsvDownload = { csv: string; filename: string; atRowLimit?: boolean };

function downloadCsv(rows: Row[], columns: CsvColumn[], name: string, admin: boolean): CsvDownload {
  return {
    csv: toCsv(admin ? adminCsvRows(rows) : rows, columns),
    filename: csvFilename(name),
    ...(admin ? { atRowLimit: rows.length >= EXPORT_ROW_LIMIT } : {}),
  };
}

const sourceCadence = z.union([
  z.object({ kind: z.literal('fixed'), everyMs: z.number().int().positive() }),
  z.object({ kind: z.literal('adaptive'), state: z.record(z.string(), z.unknown()).optional() }),
]);

const createSourceSchema = z.object({
  providerKey: z.string().trim().min(1).max(100),
  sourceKey: z.string().trim().regex(/^[a-z0-9][a-z0-9_.:-]*$/i, 'source_key 只允许字母数字与 _ . : -').max(200),
  label: z.string().trim().min(1).max(300),
  config: z.record(z.string(), z.unknown()).default({}),
  sectorTags: z.array(z.string().max(80)).max(20).optional(),
  region: z.string().trim().max(120).optional(),
  seriesKey: z.string().trim().max(160).optional(),
  cadence: sourceCadence.optional(),
  nextFetchAt: z.string().trim().min(1).optional(),
});

const updateSourceSchema = z
  .object({
    label: z.string().trim().min(1).max(300).optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    sectorTags: z.array(z.string().max(80)).max(20).nullable().optional(),
    region: z.string().trim().max(120).nullable().optional(),
    seriesKey: z.string().trim().max(160).nullable().optional(),
    cadence: sourceCadence.nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: '没有可更新字段' });

function validationError(error: z.ZodError): BadRequestException {
  return new BadRequestException({
    error: { code: 'VALIDATION', message: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ') },
  });
}

function sourceAuditSnapshot(row: Row): Row {
  return { ...row, config: sanitizeSensitiveFields(row.config, 'redact') };
}

// The independent admin console exports only the visible, typed projection.
// A cell with a formula prefix must remain text when opened in a spreadsheet.
function adminCsvRows(rows: Row[]): Row[] {
  return rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (key === 'error') return [key, value ? '抓取失败，详见受控诊断' : null];
    if (key === 'cadence') {
      const cadence = value as Row | null;
      return [key, cadence?.kind === 'fixed' && Number.isSafeInteger(cadence.everyMs)
        ? { kind: 'fixed', everyMs: cadence.everyMs } : cadence?.kind === 'adaptive' ? { kind: 'adaptive' } : null];
    }
    if (typeof value === 'string' && /^[\s\uFEFF]*[=+@-]/u.test(value)) return [key, "'" + value];
    return [key, value];
  })));
}

const SOURCE_EXPORT_COLUMNS: CsvColumn[] = [
  { key: 'source_key', label: '源Key' },
  { key: 'label', label: '名称' },
  { key: 'provider_key', label: 'Provider' },
  { key: 'status', label: '状态' },
  { key: 'cadence', label: '节奏' },
  { key: 'region', label: '地区' },
  { key: 'last_fetch_at', label: '上次抓取' },
  { key: 'next_fetch_at', label: '下次抓取' },
  { key: 'fetch_count', label: '抓取次数' },
  { key: 'entity_count', label: '实体数' },
  { key: 'created_at', label: '创建时间' },
];

const FETCH_EXPORT_COLUMNS: CsvColumn[] = [
  { key: 'started_at', label: '开始' },
  { key: 'finished_at', label: '结束' },
  { key: 'source_key', label: '源' },
  { key: 'status', label: '状态' },
  { key: 'total', label: '总数' },
  { key: 'added', label: '新增' },
  { key: 'updated', label: '更新' },
  { key: 'removed', label: '移除' },
  { key: 'cost_cents', label: '成本分' },
  { key: 'error', label: '错误' },
];

const ENTITY_EXPORT_COLUMNS: CsvColumn[] = [
  { key: 'source_key', label: '源' },
  { key: 'external_id', label: '外部ID' },
  { key: 'name', label: '名称' },
  { key: 'domain', label: '域名' },
  { key: 'country', label: '国家' },
  { key: 'entity_kind', label: '类型' },
  { key: 'first_seen_at', label: '首次出现' },
  { key: 'last_seen_at', label: '最近出现' },
  { key: 'withdrawn_at', label: '退出时间' },
];

const LEAD_EXPORT_COLUMNS: CsvColumn[] = [
  { key: 'created_at', label: '创建' },
  { key: 'company_name', label: '公司' },
  { key: 'domain', label: '域名' },
  { key: 'country', label: '国家' },
  { key: 'queue', label: '队列' },
  { key: 'fit_verdict', label: 'Fit' },
  { key: 'total_score', label: '总分' },
  { key: 'scored_at', label: '评分时间' },
  { key: 'status', label: '状态' },
];

@Injectable()
export class OpsService {
  private readonly logger = new Logger(OpsService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly database: OpsDatabase,
    private readonly temporal: OpsTemporalService,
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
    private readonly exportThrottle: OpsExportThrottle,
    private readonly realtime: RealtimeEventsService,
  ) {}

  /** 导出入闸：每个操作员每小时最多 N 次（OPS_EXPORT_HOURLY_LIMIT）。 */
  private assertExportAllowed(actorId: string): void {
    if (!this.exportThrottle.allow(actorId)) {
      throw new HttpException(
        {
          error: {
            code: 'EXPORT_RATE_LIMITED',
            message: `导出频率超限（每小时最多 ${this.config.OPS_EXPORT_HOURLY_LIMIT} 次），请稍后再试`,
          },
        },
        429,
      );
    }
  }

  /** 每次批量导出留一条审计：动作、筛选条件、行数、是否截断。 */
  private async auditExport(
    actorId: string,
    action: string,
    target: string,
    rows: number,
    filters: Record<string, unknown>,
    workspaceId?: string,
    admin = false,
  ): Promise<void> {
    await this.audit.record({
      realm: 'ops',
      actorId,
      ...(workspaceId ? { workspaceId } : {}),
      action,
      target,
      detail: { rows, truncated: rows >= EXPORT_ROW_LIMIT, filters },
    }, admin ? () => {
      throw new ServiceUnavailableException({ error: { code: 'EXPORT_AUDIT_UNAVAILABLE' } });
    } : undefined);
  }

  private requireOwnerPool(db: { hasOwnerPool: boolean }, actionLabel: string): void {
    if (!db.hasOwnerPool) {
      throw new BadRequestException({
        error: { code: 'OWNER_REQUIRED', message: `${actionLabel}需要 OWNER_DATABASE_URL` },
      });
    }
  }

  private async safe<T extends Row>(query: () => Promise<T[]>, fallback: T[] = []): Promise<T[]> {
    try { return await query(); } catch { return fallback; }
  }

  async overview() {
    const db = this.database.db;
    const [health, probe, engine, temporalReachable] = await Promise.all([
      db.health(),
      this.database.ready(),
      this.engineReadiness(),
      this.temporal.health(),
    ]);
    const [providersByStatus, sourcesByStatus, fetchStats24h, failedFetches, sanctions, leases] =
      await Promise.all([
        this.safe(() => db.query(`SELECT status, count(*)::text n FROM data_provider GROUP BY status`)),
        this.safe(() => db.query(`SELECT ${SOURCE_OPERATING_STATUS} AS status, count(*)::text n FROM monitored_source s GROUP BY 1`)),
        this.safe(() => db.query(`SELECT status, count(*)::text n FROM source_fetch WHERE started_at > now() - interval '24 hours' GROUP BY status`)),
        this.safe(() => db.query(
          `SELECT f.id::text, s.source_key, s.label, left(f.error, 300) AS error, f.started_at
           FROM source_fetch f JOIN monitored_source s ON s.id = f.source_id
           WHERE f.status = 'FAILED' ORDER BY f.started_at DESC LIMIT 10`,
        )),
        this.safe(() => db.query(`SELECT key, label, status, last_refreshed_at, last_fetch_status, record_count FROM sanctions_source ORDER BY key`)),
        this.safe(() => db.query(
          `SELECT DISTINCT ON (role) role, state, last_seen_at FROM runtime_process_lease ORDER BY role, last_seen_at DESC`,
        )),
      ]);
    const deadDeliveries = db.hasOwnerPool
      ? await db.ownerRead('outbox.dead_overview').catch(() => {
          this.logger.warn('运营概览无法读取引擎 Outbox 死信数（outbox.dead_overview）');
          return [];
        })
      : [];
    return {
      engine,
      db: health,
      probe,
      providersByStatus,
      sourcesByStatus,
      fetchStats24h,
      failedFetches,
      sanctions,
      leases,
      redLights: {
        deadDeliveries: Number(deadDeliveries[0]?.n ?? -1),
        temporal: { reachable: temporalReachable },
      },
    };
  }

  private async engineReadiness(): Promise<Record<string, unknown>> {
    try {
      const res = await fetchEngineReadiness(this.config.ENGINE_ORIGIN);
      const body = (await res.json().catch(() => null)) as {
        status?: string;
        components?: unknown;
      } | null;
      const components = body?.components;
      const entries = components && typeof components === 'object' && !Array.isArray(components)
        && Object.getPrototypeOf(components) === Object.prototype
        ? Object.entries(components as Row) : [];
      const failedComponents: Array<{ name: string; status: string }> = [];
      for (const [name, value] of entries) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
        const { status, code } = value as Row;
        if (typeof status !== 'string' || !status || status === 'ok' || status === 'retired') continue;
        if (status === 'not_proven' && typeof code === 'string' && code.startsWith('RETIRED_')) continue;
        failedComponents.push({ name, status });
      }
      const ready = res.status === 200 && body?.status === 'ready';
      return { reachable: true, httpStatus: res.status, ready, failedComponents };
    } catch (error) {
      return { reachable: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async providers(): Promise<Row[]> {
    return this.database.db.query(
      `SELECT id::text, key, class, status, cost_per_call_cents, config, created_at,
              CASE WHEN key IN ('${WEB_WATCH_PROVIDER}', 'google_patents') THEN 'RETIRED' END AS automation_status
       FROM data_provider ORDER BY key`,
    );
  }

  async setProviderStatus(key: string, status: string, actorId: string): Promise<Row> {
    if (!PROVIDER_STATUSES.has(status)) throw new BadRequestException({ error: { code: 'VALIDATION', message: 'status 需要 ENABLED|DISABLED' } });
    const db = await this.database.writable();
    const before = await db.query(`SELECT key, status FROM data_provider WHERE key = $1`, [key]);
    if (before.length === 0) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: `provider ${key} 不存在` } });
    this.requireOwnerPool(db, '切换数据源状态');
    const after = await db.ownerWrite('data_provider.status', [key, status], actorId);
    await this.audit.record({ realm: 'ops', actorId, action: 'provider.status', target: key, detail: { before: before[0], after: after[0] } });
    return {
      provider: after[0],
      note: '运行时 Kill Switch 已翻转;机器真值仍在引擎仓 docs/governance/provider-registry.json,此处不回写该文件。',
    };
  }

  async sources(query: { status?: string; q?: string; limit?: number }): Promise<Row[]> {
    const limit = Math.min(query.limit ?? 100, 500);
    return this.database.db.query(
      `SELECT s.id::text, s.provider_key, s.source_key, s.label, s.region, s.series_key, ${SOURCE_OPERATING_STATUS} AS status,
              s.cadence, s.sector_tags, s.last_fetch_at, s.next_fetch_at, s.created_at,
              (SELECT count(*)::text FROM source_fetch f WHERE f.source_id = s.id) AS fetch_count,
              (SELECT count(*)::text FROM source_entity e WHERE e.source_id = s.id AND e.withdrawn_at IS NULL) AS entity_count,
              (SELECT f.status FROM source_fetch f WHERE f.source_id = s.id ORDER BY f.started_at DESC LIMIT 1) AS last_fetch_status
       FROM monitored_source s
       WHERE ($1::text IS NULL OR ${SOURCE_OPERATING_STATUS} = $1)
         AND ($2::text IS NULL OR s.source_key ILIKE '%' || $2 || '%' OR s.label ILIKE '%' || $2 || '%')
       ORDER BY s.created_at DESC LIMIT $3`,
      [query.status ?? null, query.q ?? null, limit],
    );
  }

  async source(id: string, preciseVersion = false): Promise<{ source: Row; recentFetches: Row[] }> {
    const db = this.database.db;
    const rows = await db.query(
      `SELECT s.id::text, s.provider_key, s.source_key, s.label, s.config, s.sector_tags, s.region, s.series_key,
              ${SOURCE_OPERATING_STATUS} AS status, s.cadence, s.last_fetch_at, s.next_fetch_at, s.created_at, s.updated_at,
              to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS confirmed_version,
              (SELECT count(*)::text FROM source_fetch f WHERE f.source_id = s.id) AS fetch_count,
              (SELECT count(*)::text FROM source_fetch f WHERE f.source_id = s.id AND f.status = 'FAILED') AS failed_fetch_count,
              (SELECT count(*)::text FROM source_entity e WHERE e.source_id = s.id AND e.withdrawn_at IS NULL) AS entity_count
       FROM monitored_source s WHERE s.id = $1`,
      [id],
    );
    if (rows.length === 0) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '源不存在' } });
    const fetches = await db.query(
      `SELECT id::text, status, total, added, updated, removed, unchanged, cost_cents, parser_version,
              left(error, 500) AS error, started_at, finished_at
       FROM source_fetch WHERE source_id = $1 ORDER BY started_at DESC LIMIT 10`,
      [id],
    );
    const { confirmed_version, ...source } = rows[0];
    if (preciseVersion) source.updated_at = confirmed_version;
    return { source, recentFetches: fetches };
  }

  async setSourceStatus(id: string, status: string, actorId: string): Promise<Row> {
    if (!SOURCE_STATUSES.has(status)) throw new BadRequestException({ error: { code: 'VALIDATION', message: 'status 需要 ACTIVE|PAUSED|ARCHIVED' } });
    const db = await this.database.writable();
    const before = await db.query(`SELECT id::text, source_key, status FROM monitored_source WHERE id = $1`, [id]);
    if (before.length === 0) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '源不存在' } });
    this.requireOwnerPool(db, '修改源状态');
    const rows = await db.ownerWrite('monitored_source.status', [id, status], actorId);
    await this.audit.record({ realm: 'ops', actorId, action: 'source.status', target: String(before[0].source_key), detail: { before: before[0], after: rows[0] } });
    return { source: rows[0] };
  }

  async setWorkspaceStatus(
    id: string, status: string, actorId: string, note?: string, admin?: { confirmedName?: string },
  ): Promise<Row> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new HttpException({ error: { code: 'VALIDATION_ERROR', message: 'id 必须是 UUID' } }, 400);
    }
    if (!WORKSPACE_STATUSES.has(status)) {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'status 需要 ACTIVE|DISABLED|ARCHIVED' } });
    }
    if (note === 'PURGED') {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'PURGED 为系统保留的清理标记' } });
    }
    const now = new Date();
    const { before, after, revokedAuthorizations, revokedSessions } = await this.prisma.withWorkspace(id, async (tx) => {
      await lockFollowupClass(tx, id, 'exclusive');
      if (admin) {
        await tx.$queryRaw`SELECT id FROM workspace WHERE id = ${id}::uuid FOR UPDATE`;
      }
      const current = await tx.workspace.findUnique({
        where: { id },
        select: { id: true, name: true, status: true, statusNote: true },
      });
      if (!current) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '工作空间不存在' } });
      if (admin && status !== 'ACTIVE' && current.name !== admin.confirmedName) {
        throw new ConflictException({ error: {
          code: 'WORKSPACE_CONFIRMATION_CHANGED', message: '工作空间名称已变化，请重新核对目标。',
        } });
      }
      const purgeReceipt = await tx.workspacePurgeReceipt.findFirst({
        where: { workspaceId: id }, select: { id: true },
      });
      if (current.statusNote === 'PURGED' || purgeReceipt) {
        throw new ConflictException({ error: {
          code: 'WORKSPACE_ALREADY_PURGED', message: '已进入物理清理的工作空间不能再修改状态',
        } });
      }
      const updated = await tx.workspace.update({
        where: { id },
        data: {
          status: status as 'ACTIVE' | 'DISABLED' | 'ARCHIVED',
          statusUpdatedAt: now,
          statusUpdatedBy: actorId,
          statusNote: note ?? null,
        },
        select: { id: true, name: true, status: true, statusUpdatedAt: true },
      });
      await tx.workspaceRegistry.updateMany({
        where: { workspaceId: id },
        data: { enabled: status === 'ACTIVE' },
      });
      // Admin status changes require a durable audit. The admin-only projection and
      // realtime notifications run later and cannot substitute for this transaction.
      const finish = async (revokedAuthorizations: number, revokedSessions: { jti: string }[]) => {
        if (admin) {
          await tx.auditLog.create({ data: {
            realm: 'ops', actorId, workspaceId: id, action: 'workspace.status', target: id,
            detail: {
              before: { status: current.status }, after: { status: updated.status },
              revokedAuthorizations, revokedSessions: revokedSessions.length,
            },
          } });
        }
        return { before: current, after: updated, revokedAuthorizations, revokedSessions };
      };
      if (status === 'ACTIVE') return finish(0, []);
      // M2.0：停用/归档联动撤销该空间全部未过期执行授权（campaign 控制面 §8）与活跃租户会话。
      const authResult = await tx.campaignExecutionAuthorization.updateMany({
        where: { workspaceId: id, state: 'ISSUED' },
        data: { state: 'REVOKED', revokedAt: now, revokeReason: `WORKSPACE_${status}` },
      });
      const members = await tx.membership.findMany({
        where: { workspaceId: id, status: 'active' },
        select: { userId: true },
      });
      const memberIds = members.map((member) => member.userId);
      const sessions = await tx.session.updateManyAndReturn({
        where: {
          realm: 'tenant',
          subjectType: 'user',
          revokedAt: null,
          OR: [
            { workspaceId: id },
            ...(memberIds.length > 0 ? [{ workspaceId: null, subjectId: { in: memberIds } }] : []),
          ],
        },
        data: { revokedAt: now },
        select: { jti: true },
      });
      return finish(authResult.count, sessions);
    });
    if (after.status !== 'ACTIVE') {
      this.realtime.disconnectWorkspaceAccess(after.id);
      this.realtime.disconnectSessions(revokedSessions);
    }
    if (!admin) await this.audit.record({
      realm: 'ops',
      actorId,
      workspaceId: id,
      action: 'workspace.status',
      target: String(before.name),
      detail: { before, after, revokedAuthorizations, revokedSessions: revokedSessions.length },
    });
    return { workspace: after };
  }

  async deleteSource(id: string, actorId: string, expected?: { key: string; updatedAt: string }): Promise<Row> {
    const db = await this.database.writable();
    this.requireOwnerPool(db, '删除');
    const [deleted] = await db.ownerWrite<{ id: string; source_key: string; status: string }>(
      expected ? 'monitored_source.delete.confirmed' : 'monitored_source.delete',
      expected ? [id, expected.key, expected.updatedAt] : [id],
      actorId,
    );
    if (!deleted) {
      const [source] = await db.query(
        'SELECT source_key, updated_at = $2::timestamptz AS matches FROM monitored_source WHERE id = $1',
        [id, expected?.updatedAt ?? null],
      );
      if (!source) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '源不存在' } });
      if (expected && (source.source_key !== expected.key || !source.matches)) {
        throw new ConflictException({ error: { code: 'RESOURCE_CHANGED', message: '监控源已变化，请重新确认' } });
      }
      throw new ConflictException({
        error: { code: 'HAS_DATA', message: '该源已有抓取、实体或变更记录，不能删除，请改用 ARCHIVED' },
      });
    }
    await this.audit.record({
      realm: 'ops',
      actorId,
      action: 'source.delete',
      target: deleted.source_key,
      detail: { before: deleted },
    });
    return { deleted: deleted.source_key };
  }

  async createSource(input: unknown, actorId: string): Promise<Row> {
    const parsed = createSourceSchema.safeParse(input);
    if (!parsed.success) throw validationError(parsed.error);
    const b = parsed.data;
    if (b.providerKey === WEB_WATCH_PROVIDER) {
      throw new ConflictException({
        error: { code: 'WEBSITE_WATCH_RETIRED', message: '官网监测已停运，无法新建登记' },
      });
    }
    if (b.nextFetchAt && Number.isNaN(Date.parse(b.nextFetchAt))) {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'nextFetchAt 需要 ISO 时间' } });
    }
    const db = await this.database.writable();
    const dup = await db.query(`SELECT source_key FROM monitored_source WHERE source_key = $1`, [b.sourceKey]);
    if (dup.length > 0) throw new ConflictException({ error: { code: 'DUPLICATE', message: `source_key 已存在:${b.sourceKey}` } });
    this.requireOwnerPool(db, '新建源');
    const id = randomUUID();
    const rows = await db.ownerWrite(
      'monitored_source.create',
      [
        id,
        b.providerKey,
        b.sourceKey,
        b.label,
        JSON.stringify(b.config ?? {}),
        b.sectorTags && b.sectorTags.length > 0 ? JSON.stringify(b.sectorTags) : null,
        b.region ?? null,
        b.seriesKey ?? null,
        b.cadence ? JSON.stringify(b.cadence) : null,
        b.nextFetchAt ? new Date(b.nextFetchAt).toISOString() : null,
      ],
      actorId,
    );
    await this.audit.record({
      realm: 'ops',
      actorId,
      action: 'source.create',
      target: b.sourceKey,
      detail: { after: sourceAuditSnapshot(rows[0]) },
    });
    return { source: rows[0] };
  }

  async updateSource(id: string, input: unknown, actorId: string): Promise<Row> {
    const parsed = updateSourceSchema.safeParse(input);
    if (!parsed.success) throw validationError(parsed.error);
    const db = await this.database.writable();
    const before = await db.query(
      `SELECT id::text, source_key, label, config, sector_tags, region, series_key, cadence FROM monitored_source WHERE id = $1`,
      [id],
    );
    if (before.length === 0) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '源不存在' } });
    this.requireOwnerPool(db, '更新源');
    const b = parsed.data;
    const changes = JSON.stringify({
      label: b.label,
      config: b.config,
      sector_tags: b.sectorTags,
      region: b.region,
      series_key: b.seriesKey,
      cadence: b.cadence,
    });
    const [updated] = await db.ownerWrite('monitored_source.update', [id, changes], actorId);
    if (!updated) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '源不存在' } });
    await this.audit.record({
      realm: 'ops',
      actorId,
      action: 'source.update',
      target: String(before[0].source_key),
      detail: { before: sourceAuditSnapshot(before[0]), after: sourceAuditSnapshot(updated) },
    });
    return { source: updated };
  }

  async workspaces(): Promise<Row[]> {
    // workspace 是 SaaS 自有库的表；member_count 经 SECURITY DEFINER RPC 跨空间聚合（FORCE RLS 下不泄漏行）。
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        name: string;
        status: string;
        status_updated_at: Date | null;
        status_note: string | null;
        created_at: Date;
        member_count: bigint;
      }>
    >`SELECT id, name, status, status_updated_at, status_note, created_at, member_count FROM public.app_ops_list_workspaces()`;
    return rows.map((w) => ({
      id: w.id,
      name: w.name,
      status: w.status,
      status_updated_at: w.status_updated_at,
      status_note: w.status_note,
      created_at: w.created_at,
      members: String(w.member_count),
    }));
  }

  private assertUuid(id: string): void {
    if (!UUID_RE.test(id)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'id 必须是 UUID' } });
    }
  }

  /**
   * 双库工作空间一致性对账（MT-P1）：
   * - 有 OWNER_DATABASE_URL 时扫描 global_dev.workspace 全集（含引擎孤儿空间），complete=true；
   * - 仅有 app_user 池时逐租户通过 withWorkspace 核验，仍可检出 onlyInSaas 与 nameMismatches，complete=false。
   */
  async reconcileWorkspaces() {
    const [saasRows, memberRows] = await Promise.all([
      this.prisma.workspace.findMany({
        select: {
          id: true,
          name: true,
          status: true,
          onboardingCompletedAt: true,
          onboardingCompanyId: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.$queryRaw<Array<{ id: string; member_count: bigint }>>`
        SELECT id, member_count FROM public.app_ops_list_workspaces()
      `,
    ]);
    const memberCountById = new Map(memberRows.map((row) => [row.id, Number(row.member_count)]));

    const db = this.database.db;
    let complete = false;
    let warning: string | undefined;
    const engineMap = new Map<string, { id: string; name: string; createdAt: string | null }>();

    if (db.hasOwnerPool) {
      const engineRows = await db.ownerRead<{ id: string; name: string; created_at: Date | string }>(
        'workspace.reconcile',
      );
      for (const row of engineRows) {
        engineMap.set(row.id, {
          id: row.id,
          name: row.name,
          createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
        });
      }
      complete = true;
    } else {
      warning = 'OWNER_DATABASE_URL 未配置，仅核验 SaaS 已知空间，无法扫描引擎库孤儿空间';
      for (const row of saasRows) {
        const found = await db.withWorkspace(row.id, async (client) => {
          const { rows } = await client.query<{ id: string; name: string; created_at: Date | string }>(
            `SELECT id::text, name, created_at FROM workspace WHERE id = $1`,
            [row.id],
          );
          return rows[0] ?? null;
        });
        if (found) {
          engineMap.set(found.id, {
            id: found.id,
            name: found.name,
            createdAt: found.created_at instanceof Date ? found.created_at.toISOString() : String(found.created_at ?? ''),
          });
        }
      }
    }

    const saasIds = new Set(saasRows.map((row) => row.id));
    const onlyInSaas: Array<Record<string, unknown>> = [];
    const nameMismatches: Array<Record<string, unknown>> = [];
    let matchedCount = 0;

    for (const row of saasRows) {
      const engine = engineMap.get(row.id);
      if (!engine) {
        onlyInSaas.push({
          id: row.id,
          name: row.name,
          status: row.status,
          onboardingCompletedAt: row.onboardingCompletedAt?.toISOString() ?? null,
          memberCount: memberCountById.get(row.id) ?? 0,
          createdAt: row.createdAt.toISOString(),
        });
        continue;
      }
      matchedCount += 1;
      if (engine.name !== row.name) {
        nameMismatches.push({
          id: row.id,
          saasName: row.name,
          engineName: engine.name,
          saasStatus: row.status,
        });
      }
    }

    const onlyInEngine = complete
      ? [...engineMap.values()].filter((row) => !saasIds.has(row.id))
      : [];

    return {
      complete,
      ...(warning ? { warning } : {}),
      summary: {
        saasTotal: saasRows.length,
        engineTotal: engineMap.size,
        matchedCount,
        onlyInSaasCount: onlyInSaas.length,
        onlyInEngineCount: onlyInEngine.length,
        nameMismatchCount: nameMismatches.length,
      },
      onlyInSaas,
      onlyInEngine,
      nameMismatches,
    };
  }

  private async queryEngineWorkspaceSummary(workspaceId: string): Promise<Record<string, unknown>> {
    try {
      const db = this.database.db;
      return await db.withWorkspace(workspaceId, async (client) => {
        const [wsRes, docRes, entityRes] = await Promise.all([
          client.query<{ id: string; name: string; created_at: Date | string }>(
            `SELECT id::text, name, created_at FROM workspace WHERE id = $1`,
            [workspaceId],
          ),
          client.query<{ total: string; total_bytes: string; pending_upload: string }>(
            `SELECT count(*)::text AS total,
                    coalesce(sum(size_bytes), 0)::text AS total_bytes,
                    count(*) FILTER (WHERE status = 'pending_upload')::text AS pending_upload
             FROM seller_document WHERE deleted_at IS NULL`,
          ),
          client.query<{
            companies: string;
            icps: string;
            discovery_runs: string;
            canonical_companies: string;
            canonical_contacts: string;
            leads: string;
          }>(
            `SELECT
               (SELECT count(*)::text FROM company_profile WHERE deleted_at IS NULL) AS companies,
               (SELECT count(*)::text FROM icp_definition) AS icps,
               (SELECT count(*)::text FROM discovery_run) AS discovery_runs,
               (SELECT count(*)::text FROM canonical_company) AS canonical_companies,
               (SELECT count(*)::text FROM canonical_contact) AS canonical_contacts,
               (SELECT count(*)::text FROM lead) AS leads`,
          ),
        ]);
        const ws = wsRes.rows[0] ?? null;
        const docs = docRes.rows[0];
        const entities = entityRes.rows[0];
        return {
          available: true,
          exists: ws !== null,
          name: ws?.name ?? null,
          createdAt: ws?.created_at instanceof Date ? ws.created_at.toISOString() : (ws?.created_at ?? null),
          sellerDocuments: {
            total: Number(docs?.total ?? 0),
            totalBytes: Number(docs?.total_bytes ?? 0),
            pendingUpload: Number(docs?.pending_upload ?? 0),
          },
          counts: {
            companies: Number(entities?.companies ?? 0),
            icps: Number(entities?.icps ?? 0),
            discoveryRuns: Number(entities?.discovery_runs ?? 0),
            canonicalCompanies: Number(entities?.canonical_companies ?? 0),
            canonicalContacts: Number(entities?.canonical_contacts ?? 0),
            leads: Number(entities?.leads ?? 0),
          },
        };
      });
    } catch {
      return { available: false, exists: false, name: null, createdAt: null, sellerDocuments: null, counts: null };
    }
  }

  // The management console needs totals, not the member directory used by the
  // original operations page. Keep personal fields out of this query and response.
  async workspaceOverview(workspaceId: string) {
    this.assertUuid(workspaceId);
    const summary = await this.prisma.withWorkspace(workspaceId, async tx => {
      const workspace = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true, name: true, status: true, statusNote: true },
      });
      if (!workspace) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '工作空间不存在' } });
      const [total, active, pendingActivation, registry, quota] = await Promise.all([
        tx.membership.count({ where: { workspaceId } }),
        tx.membership.count({ where: { workspaceId, status: 'active' } }),
        tx.membership.count({ where: {
          workspaceId, OR: [{ status: 'pending_activation' }, { user: { status: 'pending_activation' } }],
        } }),
        tx.workspaceRegistry.findUnique({ where: { workspaceId }, select: { enabled: true } }),
        tx.workspaceStorageQuota.findUnique({ where: { workspaceId }, select: {
          maxDocumentsPerWorkspace: true, maxDocumentsPerCompany: true, maxBytesPerWorkspace: true,
        } }),
      ]);
      const limit = quota ?? DEFAULT_STORAGE_QUOTA;
      return {
        workspace, registry, memberSummary: { total, active, pendingActivation },
        storageQuota: {
          workspaceId, maxDocumentsPerWorkspace: limit.maxDocumentsPerWorkspace,
          maxDocumentsPerCompany: limit.maxDocumentsPerCompany,
          maxBytesPerWorkspace: limit.maxBytesPerWorkspace.toString(),
        },
      };
    });
    const [activeSessions, engine] = await Promise.all([
      this.prisma.session.count({
        where: { realm: 'tenant', subjectType: 'user', workspaceId, revokedAt: null, expiresAt: { gt: new Date() } },
      }),
      this.documentOverview(workspaceId),
    ]);
    return { ...summary, activeSessions, engine };
  }

  private async documentOverview(workspaceId: string) {
    try {
      return await this.database.db.withWorkspace(workspaceId, async client => {
        const { rows: [row] } = await client.query<{
          present: boolean; total: string; total_bytes: string | null; pending: string;
        }>(
          `SELECT EXISTS (SELECT FROM workspace WHERE id = $1) AS present,
                  count(*) FILTER (WHERE status <> 'rejected' OR content_hash IS NOT NULL)::text AS total,
                  CASE WHEN bool_or(NOT storage_size_verified AND
                    (content_hash IS NOT NULL OR status IN ('queued','processing','ready','failed_terminal')))
                    THEN NULL ELSE coalesce(sum(size_bytes), 0)::text END AS total_bytes,
                  count(*) FILTER (WHERE status IN ('pending_upload','committing'))::text AS pending
             FROM seller_document WHERE workspace_id = $1 AND deleted_at IS NULL`,
          [workspaceId],
        );
        return {
          available: true, exists: row.present, sellerDocuments: row.present ? {
            total: Number(row.total), totalBytes: row.total_bytes === null ? null : Number(row.total_bytes),
            pendingUpload: Number(row.pending),
          } : null,
        };
      });
    } catch {
      return { available: false, exists: false, sellerDocuments: null };
    }
  }

  async workspaceDetail(workspaceId: string) {
    this.assertUuid(workspaceId);
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 86_400_000);

    const saasData = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId } });
      if (!workspace) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '工作空间不存在' } });
      }
      const [
        members,
        registry,
        storageRow,
        campaigns,
        qgos,
        saos,
        outreachBatches,
        outreachSends30d,
        deletionMirrors,
      ] = await Promise.all([
        tx.membership.findMany({
          where: { workspaceId },
          include: { user: { select: { email: true, status: true } } },
          orderBy: { createdAt: 'asc' },
        }),
        tx.workspaceRegistry.findUnique({ where: { workspaceId } }),
        tx.workspaceStorageQuota.findUnique({ where: { workspaceId } }),
        tx.campaign.count({ where: { workspaceId } }),
        tx.qgo.count({ where: { workspaceId } }),
        tx.sao.count({ where: { workspaceId } }),
        tx.outreachBatch.count({ where: { workspaceId } }),
        tx.outreachSend.count({ where: { workspaceId, status: 'SENT', createdAt: { gte: thirtyDaysAgo } } }),
        tx.deletionMirror.count({ where: { workspaceId } }),
      ]);

      return {
        workspace: {
          id: workspace.id,
          name: workspace.name,
          status: workspace.status,
          statusUpdatedAt: workspace.statusUpdatedAt?.toISOString() ?? null,
          statusUpdatedBy: workspace.statusUpdatedBy ?? null,
          statusNote: workspace.statusNote ?? null,
          onboardingCompletedAt: workspace.onboardingCompletedAt?.toISOString() ?? null,
          onboardingCompanyId: workspace.onboardingCompanyId ?? null,
          createdAt: workspace.createdAt.toISOString(),
          updatedAt: workspace.updatedAt.toISOString(),
        },
        members: members.map((m) => ({
          userId: m.userId,
          email: m.user.email,
          userStatus: m.user.status,
          role: m.role,
          status: m.status,
          createdAt: m.createdAt.toISOString(),
        })),
        registry: registry
          ? {
              enabled: registry.enabled,
              cursor: registry.cursor,
              lastPulledAt: registry.lastPulledAt?.toISOString() ?? null,
            }
          : null,
        storageQuota: {
          workspaceId,
          maxDocumentsPerWorkspace: storageRow?.maxDocumentsPerWorkspace ?? DEFAULT_STORAGE_QUOTA.maxDocumentsPerWorkspace,
          maxDocumentsPerCompany: storageRow?.maxDocumentsPerCompany ?? DEFAULT_STORAGE_QUOTA.maxDocumentsPerCompany,
          maxBytesPerWorkspace: (storageRow?.maxBytesPerWorkspace ?? DEFAULT_STORAGE_QUOTA.maxBytesPerWorkspace).toString(),
          maxExportsPerDay: storageRow?.maxExportsPerDay ?? DEFAULT_STORAGE_QUOTA.maxExportsPerDay,
          isDefault: storageRow === null,
          updatedBy: storageRow?.updatedBy ?? null,
          updatedAt: storageRow?.updatedAt?.toISOString() ?? null,
        },
        saasCounts: {
          campaigns,
          qgos,
          saos,
          outreachBatches,
          outreachSends30d,
          deletionMirrors,
        },
      };
    });

    const [activeSessions, engine] = await Promise.all([
      this.prisma.session.count({
        where: { realm: 'tenant', subjectType: 'user', workspaceId, revokedAt: null, expiresAt: { gt: now } },
      }),
      this.queryEngineWorkspaceSummary(workspaceId),
    ]);

    return {
      ...saasData,
      activeSessions,
      engine,
    };
  }

  async getWorkspaceFollowupClass(workspaceId: string) {
    this.assertUuid(workspaceId);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } });
      if (!workspace) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '工作空间不存在' } });
      }
      const classification = await tx.followupWorkspaceClass.findUnique({ where: { workspaceId } });
      return classification ?? { workspaceId, dataClass: 'unclassified', version: 0 };
    });
  }

  async updateWorkspaceFollowupClass(workspaceId: string, input: unknown, actorId: string, expectedClass?: string) {
    this.assertUuid(workspaceId);
    const parsed = updateFollowupClassSchema.safeParse(input);
    if (!parsed.success) throw validationError(parsed.error);
    const data = parsed.data;
    const saved = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      if (expectedClass !== undefined) await lockFollowupClass(tx, workspaceId, 'exclusive');
      const workspace = await tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true },
      });
      if (!workspace) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '工作空间不存在' } });
      }
      if (expectedClass !== undefined) {
        const existing = await tx.followupWorkspaceClass.findUnique({ where: { workspaceId } });
        if ((existing?.dataClass ?? 'unclassified') !== expectedClass || (existing?.version ?? 0) !== data.expectedVersion) {
          throw new ConflictException({ error: { code: 'FOLLOWUP_CLASS_CONFLICT' } });
        }
      }
      const [saved] = await tx.$queryRaw<Array<{ version: number; classifiedAt: Date }>>`
        SELECT version, classified_at AS "classifiedAt"
        FROM public.app_update_followup_class(
          ${data.expectedVersion}::integer, ${data.class}, ${data.reasonCode}, ${actorId}::uuid
        )
      `;
      if (!saved) {
        throw new ConflictException({
          error: { code: 'FOLLOWUP_CLASS_CONFLICT', message: '空间已归档或分类版本已变化，请刷新' },
        });
      }
      const result = { workspaceId, dataClass: data.class, ...saved, reasonCode: data.reasonCode };
      if (expectedClass !== undefined) {
        const audit = await tx.auditLog.create({
          data: { realm: 'ops', actorId, workspaceId, action: 'workspace.followup-class.update', target: workspaceId,
            detail: { before: { class: expectedClass, version: data.expectedVersion },
              after: { class: data.class, version: saved.version }, reasonCode: data.reasonCode } },
          select: { id: true },
        });
        return { ...result, auditId: audit.id };
      }
      return result;
    });
    if (expectedClass === undefined) await this.audit.record({
      realm: 'ops',
      actorId,
      workspaceId,
      action: 'workspace.followup-class.update',
      target: workspaceId,
      detail: { class: saved.dataClass, version: saved.version, reasonCode: saved.reasonCode },
    });
    return saved;
  }

  async getWorkspaceStorageQuota(workspaceId: string) {
    this.assertUuid(workspaceId);
    const quota = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } });
      if (!workspace) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '工作空间不存在' } });
      }
      const row = await tx.workspaceStorageQuota.findUnique({ where: { workspaceId } });
      return {
        workspaceId,
        maxDocumentsPerWorkspace: row?.maxDocumentsPerWorkspace ?? DEFAULT_STORAGE_QUOTA.maxDocumentsPerWorkspace,
        maxDocumentsPerCompany: row?.maxDocumentsPerCompany ?? DEFAULT_STORAGE_QUOTA.maxDocumentsPerCompany,
        maxBytesPerWorkspace: (row?.maxBytesPerWorkspace ?? DEFAULT_STORAGE_QUOTA.maxBytesPerWorkspace).toString(),
        maxExportsPerDay: row?.maxExportsPerDay ?? DEFAULT_STORAGE_QUOTA.maxExportsPerDay,
        managedDocuments: Boolean(await tx.adminDocumentEntitlement.findUnique({
          where: { workspaceId }, select: { workspaceId: true },
        })),
        isDefault: row === null,
        updatedBy: row?.updatedBy ?? null,
        updatedAt: row?.updatedAt?.toISOString() ?? null,
      };
    });

    const engineSummary = await this.queryEngineWorkspaceSummary(workspaceId);
    const docs = engineSummary.sellerDocuments as { total: number; totalBytes: number; pendingUpload: number } | null;
    return {
      ...quota,
      usage: docs
        ? {
            totalDocuments: docs.total,
            totalBytes: docs.totalBytes,
            pendingUpload: docs.pendingUpload,
          }
        : null,
    };
  }

  async updateWorkspaceStorageQuota(workspaceId: string, input: unknown, actorId: string) {
    this.assertUuid(workspaceId);
    const parsed = updateStorageQuotaSchema.safeParse(input);
    if (!parsed.success) throw validationError(parsed.error);
    const data = parsed.data;

    const { before, after } = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } });
      if (!workspace) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '工作空间不存在' } });
      }
      const prev = await tx.workspaceStorageQuota.findUnique({ where: { workspaceId } });
      const resolvedMaxExports = data.maxExportsPerDay ?? prev?.maxExportsPerDay ?? DEFAULT_STORAGE_QUOTA.maxExportsPerDay;
      const managed = await tx.adminDocumentEntitlement.findUnique({ where: { workspaceId }, select: { workspaceId: true } });
      if (managed && (!prev || data.maxDocumentsPerCompany !== prev.maxDocumentsPerCompany ||
          data.maxDocumentsPerWorkspace !== prev.maxDocumentsPerWorkspace ||
          data.maxBytesPerWorkspace !== prev.maxBytesPerWorkspace)) {
        throw new ConflictException({ error: { code: 'DOCUMENT_LIMITS_MANAGED', message: '资料份数与总字节上限已由统一管理后台接管，请刷新后重试' } });
      }
      const saved = managed ? await tx.workspaceStorageQuota.update({
        where: { workspaceId },
        data: { maxExportsPerDay: resolvedMaxExports, updatedBy: actorId },
      }) : await tx.workspaceStorageQuota.upsert({
        where: { workspaceId },
        create: {
          workspaceId,
          maxDocumentsPerWorkspace: data.maxDocumentsPerWorkspace,
          maxDocumentsPerCompany: data.maxDocumentsPerCompany,
          maxBytesPerWorkspace: data.maxBytesPerWorkspace,
          maxExportsPerDay: resolvedMaxExports,
          updatedBy: actorId,
        },
        update: {
          maxDocumentsPerWorkspace: data.maxDocumentsPerWorkspace,
          maxDocumentsPerCompany: data.maxDocumentsPerCompany,
          maxBytesPerWorkspace: data.maxBytesPerWorkspace,
          ...(data.maxExportsPerDay !== undefined ? { maxExportsPerDay: data.maxExportsPerDay } : {}),
          updatedBy: actorId,
        },
      });
      return {
        before: prev
          ? {
              maxDocumentsPerWorkspace: prev.maxDocumentsPerWorkspace,
              maxDocumentsPerCompany: prev.maxDocumentsPerCompany,
              maxBytesPerWorkspace: prev.maxBytesPerWorkspace.toString(),
              maxExportsPerDay: prev.maxExportsPerDay,
            }
          : null,
        after: {
          workspaceId: saved.workspaceId,
          maxDocumentsPerWorkspace: saved.maxDocumentsPerWorkspace,
          maxDocumentsPerCompany: saved.maxDocumentsPerCompany,
          maxBytesPerWorkspace: saved.maxBytesPerWorkspace.toString(),
          maxExportsPerDay: saved.maxExportsPerDay,
          isDefault: false,
          updatedBy: saved.updatedBy ?? null,
          updatedAt: saved.updatedAt.toISOString(),
        },
      };
    });

    await this.audit.record({
      realm: 'ops',
      actorId,
      workspaceId,
      action: 'workspace.storage-quota.update',
      target: workspaceId,
      detail: { before, after },
    });
    return after;
  }

  /** 平台运营查看 SaaS 注册用户（SaaS 自有库，不是引擎 workspace 影子行）。 */
  async users(query?: string, admin = false): Promise<Row[]> {
    const q = query?.trim();
    const rows = await this.prisma.user.findMany({
      where: q ? { email: { contains: q, mode: 'insensitive' } } : {},
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    const ids = rows.map((row) => row.id);
    const [memberships, sessions] = ids.length
      ? await Promise.all([
          this.prisma.$queryRaw<
            Array<{ user_id: string; workspace_id: string; workspace_name: string; role: string }>
          >`SELECT user_id, workspace_id, workspace_name, role FROM public.app_ops_list_user_memberships(${ids}::uuid[])`,
          this.prisma.session.findMany({
            where: { realm: 'tenant', subjectType: 'user', subjectId: { in: ids }, revokedAt: null, expiresAt: { gt: new Date() } },
            select: { subjectId: true, createdAt: true },
          }),
        ])
      : [[], []];
    const membershipMap = new Map<string, Array<{ id: string; name: string; role: string }>>();
    for (const m of memberships) {
      const list = membershipMap.get(m.user_id) ?? [];
      list.push({ id: m.workspace_id, name: m.workspace_name, role: m.role });
      membershipMap.set(m.user_id, list);
    }
    const sessionMap = new Map<string, { count: number; lastSeenAt: Date | null }>();
    for (const session of sessions) {
      const current = sessionMap.get(session.subjectId) ?? { count: 0, lastSeenAt: null };
      current.count += 1;
      if (!current.lastSeenAt || session.createdAt > current.lastSeenAt) current.lastSeenAt = session.createdAt;
      sessionMap.set(session.subjectId, current);
    }
    return rows.map((row) => ({
      id: row.id,
      email: row.email,
      status: row.status,
      ...(admin ? { updatedAt: row.updatedAt.toISOString(),
        canReactivate: row.status === 'disabled' && Boolean(row.passwordHash?.trim()) } : {}),
      createdAt: row.createdAt.toISOString(),
      workspaces: membershipMap.get(row.id) ?? [],
      activeSessions: sessionMap.get(row.id)?.count ?? 0,
      lastSeenAt: sessionMap.get(row.id)?.lastSeenAt?.toISOString() ?? null,
    }));
  }

  async setUserStatus(userId: string, status: string, actorId: string,
    expected?: { status: string; updatedAt: string }): Promise<Row> {
    if (status !== 'active' && status !== 'disabled') {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'status 只能是 active 或 disabled' } });
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const [user] = await tx.$queryRaw<Array<{id:string;status:string;updatedAt:Date;hasPassword:boolean}>>`
        SELECT id,status,updated_at AS "updatedAt",COALESCE(password_hash ~ '[^[:space:]]',false) AS "hasPassword"
        FROM public.users WHERE id=${userId}::uuid FOR UPDATE`;
      if (!user) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'user not found' } });
      if (expected && (user.status !== expected.status || user.status === status ||
          user.updatedAt.getTime() !== Date.parse(expected.updatedAt))) {
        throw new ConflictException({ error: { code: 'OPERATIONS_TARGET_CHANGED' } });
      }
      if (status === 'active' && (user.status === 'pending_activation' || !user.hasPassword)) {
        throw new ConflictException({ error: { code: 'EMPLOYMENT_REVIEW_REQUIRED' } });
      }
      const next = await tx.user.update({
        where: { id: user.id },
        data: { status, ...(expected ? { updatedAt: new Date(Math.max(Date.now(), user.updatedAt.getTime() + 1)) } : {}) },
        select: { id: true, status: true, email: true },
      });
      let revokedSessions = 0;
      if (status === 'disabled') {
        const revoked = await tx.session.updateMany({
          where: { realm: 'tenant', subjectType: 'user', subjectId: next.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        revokedSessions = revoked.count;
      }
      if (!expected) return next;
      // A failed audit must roll back the account change and all session revocations.
      const audit = await tx.auditLog.create({
        data: { realm: 'ops', actorId, action: 'ops.user.status', target: userId,
          detail: { before: { status: user.status }, after: { status }, scope: 'all_workspaces', revokedSessions } },
        select: { id: true },
      });
      return { id: next.id, status: next.status, revokedSessions, auditId: audit.id };
    });
    if (status === 'disabled') this.realtime.disconnectUser(updated.id);
    if ('auditId' in updated) return updated;
    await this.audit.record({
      realm: 'ops',
      actorId,
      action: 'ops.user.status',
      target: userId,
      detail: { status },
    });
    return { id: updated.id, email: updated.email, status: updated.status };
  }

  async runs(workspaceId: string): Promise<Row[]> {
    return this.database.db.withWorkspace(workspaceId, async (client) => {
      const { rows } = await client.query(
        `SELECT id::text, plan_id::text, icp_id::text, status, stats, created_at, completed_at
         FROM discovery_run ORDER BY created_at DESC LIMIT 50`,
      );
      return rows;
    });
  }

  async leads(workspaceId: string): Promise<Row[]> {
    return this.database.db.withWorkspace(workspaceId, async (client) => {
      const { rows } = await client.query(
        `SELECT l.id::text, l.status, l.queue, l.fit_verdict, l.total_score, l.scored_at, l.created_at,
                c.name AS company_name, c.domain AS company_domain, c.country AS company_country,
                left(l.fit_reasons::text, 300) AS fit_reasons
         FROM lead l JOIN canonical_company c ON l.canonical_company_id = c.id
         ORDER BY l.created_at DESC LIMIT 100`,
      );
      return rows;
    });
  }

  /**
   * 数据源归因漏斗（Q33 PR-1）：按 provider 统计「原始记录 → 物化公司 → 进管线 →
   * 快判 → 深判正面 → 推荐」与抓取成本。lead/raw_source_record 等是租户表（FORCE
   * RLS），按工作空间聚合（运营诊断口径）；平台级汇总待专门的跨空间读取角色。
   * 判定取每家公司最新一条 job/lead 作为现状（近似口径，文档注明）。
   */
  /**
   * M2 步 10：候选批次（CandidateBatchCompleted 事件投影，读 event_inbox，不落新表）。
   * 运营归因页展示批次产出与判定分布；旧 run 回放（缺字段）按 0/null 兼容。
   */
  async candidateBatches(workspaceId: string, opts: { limit?: number } = {}): Promise<Row[]> {
    if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'workspaceId 需要 UUID' } });
    }
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
    const rows = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.eventInbox.findMany({
        where: {
          workspaceId,
          type: 'CandidateBatchCompleted',
          OR: [{ projectionStatus: 'APPLIED' }, { projectionStatus: null }],
        },
        orderBy: { occurredAt: 'desc' },
        take: limit,
        select: { eventId: true, payload: true, occurredAt: true },
      }),
    );
    const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    const str = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);
    return rows.map((row) => {
      const payload = (row.payload ?? {}) as Record<string, unknown>;
      const queues = (payload.queues ?? {}) as Record<string, unknown>;
      return {
        event_id: row.eventId,
        occurred_at: row.occurredAt.toISOString(),
        run_ref: str(payload.run_ref),
        icp_id: str(payload.icp_id),
        batch_no: num(payload.batch_no),
        batch_ref: str(payload.batch_ref),
        scored: num(payload.scored),
        queue_recommended: num(queues.recommended),
        queue_needs_review: num(queues.needs_review),
        queue_rejected: num(queues.rejected),
        queue_suppressed: num(queues.suppressed),
        queue_sanctions_hold: num(queues.sanctions_hold),
      };
    });
  }

  async providerAttribution(workspaceId: string): Promise<Row[]> {
    if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'workspaceId 需要 UUID' } });
    }
    return this.database.db.withWorkspace(workspaceId, async (client) => {
      const { rows } = await client.query(
        `WITH provider_records AS (
           SELECT provider_key,
                  count(*)::int AS raw_records,
                  coalesce(sum(cost_cents), 0)::int AS cost_cents
           FROM raw_source_record
           GROUP BY provider_key
         ), provider_companies AS (
           SELECT r.provider_key, il.canonical_id AS company_id
           FROM raw_source_record r
           JOIN identity_link il ON il.raw_record_id = r.id
           GROUP BY 1, 2
         )
         SELECT pr.provider_key,
                pr.raw_records,
                pr.cost_cents,
                count(pc.company_id)::int AS companies,
                count(j.canonical_company_id)::int AS in_pipeline,
                count(j.canonical_company_id) FILTER (WHERE j.verdict_quick IS NOT NULL)::int AS quick_judged,
                count(j.canonical_company_id) FILTER (WHERE j.verdict_deep IN ('match','weak'))::int AS deep_positive,
                count(l.canonical_company_id) FILTER (WHERE l.queue = 'recommended')::int AS recommended
         FROM provider_records pr
         LEFT JOIN provider_companies pc ON pc.provider_key = pr.provider_key
         LEFT JOIN LATERAL (
           SELECT canonical_company_id, verdict_quick, verdict_deep
           FROM discovery_company_job
           WHERE canonical_company_id = pc.company_id
           ORDER BY updated_at DESC LIMIT 1
         ) j ON true
         LEFT JOIN LATERAL (
           SELECT canonical_company_id, queue
           FROM lead
           WHERE canonical_company_id = pc.company_id
           ORDER BY scored_at DESC NULLS LAST LIMIT 1
         ) l ON true
         GROUP BY pr.provider_key, pr.raw_records, pr.cost_cents
         ORDER BY companies DESC, pr.provider_key`,
      );
      return rows;
    });
  }

  // A clean recent page does not imply that all older events were published.
  async outboxCounts(workspaceId: string) {
    return this.database.db.withWorkspace(workspaceId, async client => {
      const { rows: [row] } = await client.query<{ unpublished: string; parked: string }>(
        `SELECT count(*) FILTER (WHERE published_at IS NULL AND parked_at IS NULL)::text AS unpublished,
                count(*) FILTER (WHERE parked_at IS NOT NULL)::text AS parked
           FROM outbox_event
          WHERE workspace_id = $1 AND (published_at IS NULL OR parked_at IS NOT NULL)`,
        [workspaceId],
      );
      return { unpublished: Number(row.unpublished), parked: Number(row.parked) };
    });
  }

  async outbox(workspaceId: string): Promise<Row[]> {
    return this.database.db.withWorkspace(workspaceId, async (client) => {
      const { rows } = await client.query(
        `SELECT id::text, event_id::text, event_type, occurred_at, published_at, parked_at
         FROM outbox_event ORDER BY occurred_at DESC LIMIT 100`,
      );
      return rows;
    });
  }

  async fetches(query: { status?: string; limit?: number }): Promise<Row[]> {
    const limit = Math.min(query.limit ?? 50, 200);
    return this.database.db.query(
      `SELECT f.id::text, f.source_id::text, s.source_key, s.label AS source_label, f.status,
              f.total, f.added, f.updated, f.removed, f.unchanged, f.cost_cents,
              left(f.error, 500) AS error, f.started_at, f.finished_at
       FROM source_fetch f JOIN monitored_source s ON s.id = f.source_id
       WHERE ($1::text IS NULL OR f.status = $1)
       ORDER BY f.started_at DESC LIMIT $2`,
      [query.status ?? null, limit],
    );
  }

  async changes(query: { type?: string; limit?: number }): Promise<Row[]> {
    const limit = Math.min(query.limit ?? 50, 200);
    return this.database.db.query(
      `SELECT c.id::text, s.source_key, c.external_id, c.change_type, c.detail, c.created_at,
              (SELECT e.name FROM source_entity e WHERE e.source_id = c.source_id AND e.external_id = c.external_id) AS entity_name
       FROM source_entity_change c JOIN monitored_source s ON s.id = c.source_id
       WHERE ($1::text IS NULL OR c.change_type = $1)
       ORDER BY c.created_at DESC LIMIT $2`,
      [query.type ?? null, limit],
    );
  }

  async traces(workspaceId: string, query: { status?: string; limit?: number }): Promise<Row[]> {
    const limit = Math.min(query.limit ?? 100, 500);
    return this.database.db.withWorkspace(workspaceId, async (client) => {
      const { rows } = await client.query(
        `SELECT id::text, task, op, provider, model, status, left(error_message, 500) AS error_message,
                latency_ms, input_tokens, output_tokens, cost_usd, created_at
         FROM ai_trace
         WHERE ($1::text IS NULL OR status = $1)
         ORDER BY created_at DESC LIMIT $2`,
        [query.status ?? null, limit],
      );
      return rows;
    });
  }

  async exportSources(actorId: string, status?: string, admin = false): Promise<CsvDownload> {
    this.assertExportAllowed(actorId);
    const rows = await this.database.db.query(
      `SELECT s.source_key, s.label, s.provider_key, ${SOURCE_OPERATING_STATUS} AS status, s.cadence, s.region, s.series_key,
              s.last_fetch_at, s.next_fetch_at, s.created_at,
              (SELECT count(*) FROM source_fetch f WHERE f.source_id = s.id) AS fetch_count,
              (SELECT count(*) FROM source_entity e WHERE e.source_id = s.id AND e.withdrawn_at IS NULL) AS entity_count
       FROM monitored_source s
       WHERE ($1::text IS NULL OR ${SOURCE_OPERATING_STATUS} = $1)
       ORDER BY s.created_at DESC LIMIT 5000`,
      [status ?? null],
    );
    await this.auditExport(actorId, 'export.sources', status ?? '*', rows.length, { status: status ?? null }, undefined, admin);
    return downloadCsv(rows, SOURCE_EXPORT_COLUMNS, 'sources', admin);
  }

  async exportFetches(actorId: string, status?: string, admin = false): Promise<CsvDownload> {
    this.assertExportAllowed(actorId);
    const rows = await this.database.db.query(
      `SELECT f.started_at, f.finished_at, s.source_key, f.status, f.total, f.added, f.updated,
              f.removed, f.unchanged, f.cost_cents, f.error
       FROM source_fetch f JOIN monitored_source s ON s.id = f.source_id
       WHERE ($1::text IS NULL OR f.status = $1)
       ORDER BY f.started_at DESC LIMIT 5000`,
      [status ?? null],
    );
    await this.auditExport(actorId, 'export.fetches', status ?? '*', rows.length, { status: status ?? null }, undefined, admin);
    return downloadCsv(rows, FETCH_EXPORT_COLUMNS, 'fetches', admin);
  }

  async exportEntities(actorId: string, sourceId?: string, search?: string, admin = false): Promise<CsvDownload> {
    this.assertExportAllowed(actorId);
    if (sourceId && !/^[0-9a-f-]{36}$/i.test(sourceId)) {
      throw new BadRequestException({ error: { code: 'VALIDATION', message: 'sourceId 需要 UUID' } });
    }
    const rows = await this.database.db.query(
      `SELECT s.source_key, e.external_id, e.name, e.domain, e.country, e.entity_kind,
              e.first_seen_at, e.last_seen_at, e.withdrawn_at
       FROM source_entity e JOIN monitored_source s ON s.id = e.source_id
       WHERE ($1::uuid IS NULL OR e.source_id = $1)
         AND ($2::text IS NULL OR e.name ILIKE '%' || $2 || '%' OR e.domain ILIKE '%' || $2 || '%')
       ORDER BY e.last_seen_at DESC LIMIT 5000`,
      [sourceId ?? null, search ?? null],
    );
    await this.auditExport(actorId, 'export.entities', sourceId ?? '*', rows.length, {
      sourceId: sourceId ?? null,
      search: admin ? Boolean(search) : search ?? null,
    }, undefined, admin);
    return downloadCsv(rows, ENTITY_EXPORT_COLUMNS, 'entities', admin);
  }

  async exportLeads(actorId: string, workspaceId: string | undefined, queue?: string, admin = false): Promise<CsvDownload> {
    this.assertExportAllowed(actorId);
    if (!workspaceId) {
      throw new BadRequestException({ error: { code: 'WORKSPACE_REQUIRED', message: 'lead 是租户表(RLS),必须带 ?workspaceId=' } });
    }
    const rows = await this.database.db.withWorkspace(workspaceId, async (client) => {
      const { rows } = await client.query(
        `SELECT l.created_at, c.name AS company_name, c.domain, c.country, l.queue, l.fit_verdict,
                l.total_score, l.scored_at, l.status
         FROM lead l JOIN canonical_company c ON c.id = l.canonical_company_id
         WHERE ($1::text IS NULL OR l.queue = $1)
         ORDER BY l.created_at DESC LIMIT 5000`,
        [queue ?? null],
      );
      return rows;
    });
    await this.auditExport(actorId, 'export.leads', workspaceId, rows.length, { queue: queue ?? null }, workspaceId, admin);
    return downloadCsv(rows, LEAD_EXPORT_COLUMNS, 'leads', admin);
  }

  async schedules(withConfirmation = false) {
    try {
      return { schedules: await this.temporal.listSchedules(withConfirmation), workflowWhitelist: SCHEDULE_WORKFLOW_WHITELIST };
    } catch {
      throw new ServiceUnavailableException({
        error: { code: 'TEMPORAL_UNAVAILABLE', message: '读取 Temporal 调度列表失败' },
      });
    }
  }

  async pauseSchedule(id: string, note: string | undefined, actorId: string, expected?: ScheduleIdentity): Promise<Row> {
    await this.temporal.pause(id, note, expected);
    await this.audit.record({ realm: 'ops', actorId, action: 'schedule.pause', target: id, detail: { note } });
    return { paused: id };
  }

  async unpauseSchedule(id: string, actorId: string, expected?: ScheduleIdentity): Promise<Row> {
    await this.temporal.unpause(id, expected);
    await this.audit.record({ realm: 'ops', actorId, action: 'schedule.unpause', target: id });
    return { unpaused: id };
  }

  async triggerSchedule(id: string, actorId: string, expected?: ScheduleIdentity): Promise<Row> {
    await this.temporal.trigger(id, expected);
    await this.audit.record({ realm: 'ops', actorId, action: 'schedule.trigger', target: id });
    return { triggered: id, note: '已触发一次立即执行(overlap=SKIP 时上一轮仍在跑会被跳过)' };
  }

  async deleteSchedule(id: string, actorId: string, expected?: ScheduleIdentity): Promise<Row> {
    await this.temporal.remove(id, expected);
    await this.audit.record({ realm: 'ops', actorId, action: 'schedule.delete', target: id });
    return { deleted: id };
  }

  async createSchedule(
    input: { scheduleId: string; workflowType: string; intervalMinutes: number; note?: string },
    actorId: string,
  ): Promise<Row> {
    await this.temporal.create(input);
    await this.audit.record({ realm: 'ops', actorId, action: 'schedule.create', target: input.scheduleId, detail: { ...input } });
    return { created: input.scheduleId };
  }

  async workflows(status?: string, limit?: number): Promise<Row[]> {
    try {
      return await this.temporal.listWorkflows(status, Math.min(limit ?? 50, 200));
    } catch {
      throw new ServiceUnavailableException({
        error: { code: 'TEMPORAL_UNAVAILABLE', message: '读取 Temporal 工作流列表失败' },
      });
    }
  }

  async auditLog(
    limit = 100,
    filter: { workspaceId?: string; realm?: 'ops' | 'tenant' | 'service' } = {},
  ): Promise<Row[]> {
    const take = Math.min(Math.max(limit, 1), 500);
    const where: { realm?: 'ops' | 'tenant' | 'service'; workspaceId?: string } = {
      ...(filter.realm ? { realm: filter.realm } : filter.workspaceId ? {} : { realm: 'ops' }),
      ...(filter.workspaceId ? { workspaceId: filter.workspaceId } : {}),
    };
    const rows = await this.prisma.auditLog.findMany({ where, orderBy: { at: 'desc' }, take });
    return rows.map((row) => ({ ...row, at: row.at.toISOString() }));
  }
}
