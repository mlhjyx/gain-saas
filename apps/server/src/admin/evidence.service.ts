import { qualityWindow, readQualityCosts, snapshot, resolveRun } from './quality-cost.js';
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, type AdminEvidence } from '@prisma/client';
import { z } from 'zod';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminDatabase } from './admin-database.js';
import { replayAttemptCosts } from './attempt-cost.js';

const resources = {
  engine: '引擎库', saas: 'SaaS 主库', channels: '渠道库', workflows: '工作流历史',
  objects: '主对象存储', media: '渠道对象存储', patents: '专利原料和索引代次', models: '模型目录与账单',
};
// Only presentation-safe summaries belong in this projection. No locations, SQL or raw provider records.
const label = z.string().trim().min(1).max(100).regex(/^[\p{L}\p{N} _.（）()、，-]+$/u);
const seconds = z.int().nonnegative().nullable().optional();
const inventory = z.strictObject({
  status: z.enum(['healthy','degraded','failed','unknown','verified']),
  owner: label.optional(), coverage: label.optional(), excluded: label.optional(), recovery: label.optional(),
  targetSeconds: seconds, actualSeconds: seconds, lossSeconds: seconds, drillAt: z.iso.datetime().optional(),
});
function summarize(row: AdminEvidence, now: Date) {
  const parsed = inventory.safeParse(row.payload);
  const info = parsed.success ? parsed.data : undefined;
  const stale = row.validUntil <= now || row.observedAt > now;
  const incomplete = row.kind === 'backup' && (!info?.coverage || !info.owner || !info.recovery ||
    !info.drillAt || Date.parse(info.drillAt) > row.observedAt.getTime() || info.actualSeconds == null ||
    info.targetSeconds == null || info.lossSeconds == null || !row.dataAt);
  let status = info?.status ?? 'unknown';
  if (stale || (!row.dataAt && row.kind === 'source' && ['healthy','verified'].includes(status))) status = 'unknown';
  if (incomplete && ['healthy','verified'].includes(status)) status = 'unknown';
  if (row.kind === 'backup' && !stale && !incomplete && info && info.actualSeconds! > info.targetSeconds! &&
      ['healthy','verified'].includes(status)) status = 'degraded';
  return { id: row.resourceId, label: label.safeParse(row.label).data ?? row.resourceId,
    status, observedAt: row.observedAt, validUntil: row.validUntil, reference: row.reference,
    isolated: row.isolated, dataAt: row.dataAt, owner: info?.owner ?? null, coverage: info?.coverage ?? null,
    excluded: info?.excluded ?? null, recovery: info?.recovery ?? null, targetSeconds: info?.targetSeconds ?? null,
    actualSeconds: info?.actualSeconds ?? null, lossSeconds: info?.lossSeconds ?? null, drillAt: info?.drillAt ?? null };
}

function cost(row: AdminEvidence, now: Date) {
  const parsed = snapshot.safeParse(row.payload);
  if (!parsed.success || parsed.data.executionId !== row.resourceId) return null;
  try {
    const { attemptCount, deliveryCount, unknownCount, attempts, settled, pendingReceipts, receivable } =
      replayAttemptCosts(parsed.data);
    const pendingCount = pendingReceipts.length;
    const confirmed = attempts.every(a => a.status === 'settled' || a.status === 'free');
    return { id: row.resourceId, label: label.safeParse(row.label).data ?? row.resourceId,
      isolated: row.isolated, reference: row.reference, observedAt: row.observedAt, validUntil: row.validUntil,
      status: row.validUntil > now && confirmed && !pendingCount && receivable ? 'verified' : 'unknown',
      report: { attemptCount, deliveryCount, unknownCount, pendingCount, estimatedCount: attempts.filter(a => a.status === 'estimated').length, settled, receivable,
        attempts: attempts.map(({attemptId, provider, status, settled, estimate}) =>
          ({ attemptId, provider, status, settled, estimate })) } };
  } catch { return null; }
}

function evidenceRows(tx: Prisma.TransactionClient, workspaceId: string, kinds: string[], q: string,
  now: Date, aliases: string[], exact = false) {
  return tx.$queryRaw<AdminEvidence[]>`
    SELECT * FROM (
      SELECT DISTINCT ON (kind, resource_id)
        workspace_id AS "workspaceId", kind, resource_id AS "resourceId", label, reference,
        observed_at AS "observedAt", valid_until AS "validUntil", data_at AS "dataAt", isolated, payload
      FROM public.admin_evidence
      WHERE workspace_id = ${workspaceId}::uuid AND kind = ANY(${kinds}::text[])
        AND observed_at <= ${now} AND (NOT isolated OR ${process.env.NODE_ENV === 'test'})
      ORDER BY kind, resource_id, observed_at DESC
    ) latest
    WHERE lower("resourceId") = ${q} OR lower(reference) = ${q} OR lower(label) = ${q} OR ${q} = ''
       OR (NOT ${exact} AND (strpos(lower("resourceId"), ${q}) > 0 OR strpos(lower(label), ${q}) > 0))
       OR (kind IN ('database', 'backup') AND "resourceId" = ANY(${aliases}::text[]))
    ORDER BY "observedAt" DESC, kind, "resourceId" LIMIT 101`;
}

export async function searchEvidence(tx: Prisma.TransactionClient, workspaceId: string, kinds: string[], q: string, now: Date) {
  const rows = await evidenceRows(tx, workspaceId, kinds, q, now, [], true);
  let truncated = rows.length > 100;
  const items = [];
  for (const row of rows.slice(0, 100)) {
    const item = row.kind === 'cost' ? cost(row, now) : summarize(row, now);
    if (!item) {
      truncated = true;
      continue;
    }
    const { id, label, status, isolated } = item;
    if (q && ![id, label, item.reference].some(text => text.toLowerCase() === q)) continue;
    items.push({ kind: row.kind as 'cost' | 'source' | 'backup' | 'database', id, label, status, isolated });
  }
  return { items, truncated };
}

const uuidValue = z.uuid();
const auditPageSize = 50;
const auditTimestamp = z.iso.datetime({ precision: 6 });
const auditCursor = z.tuple([auditTimestamp, auditTimestamp, uuidValue, z.enum(['document', 'support'])]);
interface AuditFilters {
  actorId?: string;
  originalId?: string;
  cursor?: string;
}
interface AuditRow {
  id: string;
  source: 'document' | 'support';
  action: string;
  actorId: string;
  reference: string | null;
  requestId: string | null;
  taskRunId: string | null;
  createdAt: Date;
  cursorAt: string;
  pageStarted: string;
  detail: Prisma.JsonValue;
}

function readAuditPage(tx: Prisma.TransactionClient, workspaceId: string, q: string, filters: AuditFilters) {
  const parsed = filters.cursor ? auditCursor.safeParse(filters.cursor.split('~')) : undefined;
  if (parsed && !parsed.success) throw new BadRequestException();
  const cursor = parsed?.data;
  const isUuid = uuidValue.safeParse(q).success;
  const { actorId, originalId } = filters;
  // PostgreSQL retains microseconds in both audit tables. Use the database's
  // full timestamp for the cursor and include the source to break cross-table ties.
  // The upper bound also keeps audit.read entries from this traversal out of its pages.
  return tx.$queryRaw<AuditRow[]>`
    WITH page AS (
      SELECT COALESCE(${cursor?.[0] ?? null}::timestamptz, transaction_timestamp()) AS started
    ), candidates AS (
      (SELECT d.id, 'document'::text AS source, d.action, d.actor AS "actorId", d.operation_id AS reference,
              NULL::uuid AS "requestId", NULL::uuid AS "taskRunId", d.created_at AS at, d.detail
       FROM public.admin_document_audit d CROSS JOIN page
       WHERE d.workspace_id = ${workspaceId}::uuid AND d.created_at < page.started
         ${q ? isUuid
           ? Prisma.sql`AND (d.id = ${q}::uuid OR d.actor = ${q}::uuid OR d.operation_id = ${q}::uuid)`
           : Prisma.sql`AND d.action ILIKE ${`%${q}%`}` : Prisma.empty}
         ${actorId ? Prisma.sql`AND d.actor = ${actorId}::uuid` : Prisma.empty}
         ${originalId ? Prisma.sql`AND (d.operation_id = ${originalId}::uuid OR lower(d.detail->>'requestId') = ${originalId})` : Prisma.empty}
         ${cursor ? Prisma.sql`AND (d.created_at, d.id, 'document'::text) < (${cursor[1]}::timestamptz, ${cursor[2]}::uuid, ${cursor[3]}::text)` : Prisma.empty}
       ORDER BY d.created_at DESC, d.id DESC LIMIT ${auditPageSize + 1})
      UNION ALL
      (SELECT s.id, 'support'::text AS source, s.action, s.actor_id AS "actorId", s.case_id AS reference,
              c.request_id AS "requestId", c.task_run_id AS "taskRunId", s.at, s.detail
       FROM public.admin_support_audit s CROSS JOIN page
       LEFT JOIN public.admin_support_case c ON c.workspace_id = s.workspace_id AND c.id = s.case_id
       WHERE s.workspace_id = ${workspaceId}::uuid AND s.at < page.started
         ${q ? isUuid
           ? Prisma.sql`AND (s.id = ${q}::uuid OR s.actor_id = ${q}::uuid OR s.case_id = ${q}::uuid)`
           : Prisma.sql`AND s.action ILIKE ${`%${q}%`}` : Prisma.empty}
         ${actorId ? Prisma.sql`AND s.actor_id = ${actorId}::uuid` : Prisma.empty}
         ${originalId ? Prisma.sql`AND (s.case_id = ${originalId}::uuid OR c.request_id = ${originalId}::uuid OR c.task_run_id = ${originalId}::uuid)` : Prisma.empty}
         ${cursor ? Prisma.sql`AND (s.at, s.id, 'support'::text) < (${cursor[1]}::timestamptz, ${cursor[2]}::uuid, ${cursor[3]}::text)` : Prisma.empty}
       ORDER BY s.at DESC, s.id DESC LIMIT ${auditPageSize + 1})
    )
    SELECT id, source, action, "actorId", reference, "requestId", "taskRunId", detail, at AS "createdAt",
           to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt",
           to_char(page.started AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "pageStarted"
    FROM candidates CROSS JOIN page
    ORDER BY at DESC, id DESC, source DESC LIMIT ${auditPageSize + 1}`;
}

const directoryKinds = new Set([
  'all', 'workspace', 'company', 'user', 'task', 'request', 'case', 'cost', 'source', 'database', 'backup',
]);
const documentStates = new Set(['proposed', 'pending', 'applied', 'superseded']);
const supportReasons = new Set(['customer', 'supplier', 'handoff', 'dispute', 'unknown']);
const supportStates = new Set(['waiting', 'reviewed', 'closed']);
const admissionStates = new Set(['accepted', 'rejected', 'unknown']);
const workspaceStatuses = new Set(['ACTIVE', 'DISABLED', 'ARCHIVED']);

// Strictly allowlist both keys and constrained value types/enums per audit source.
// Never pass free-text fields (such as document-limit proposal reasons) into the sanitized summary.
export function sanitizeAuditDetail(
  source: 'document' | 'support',
  detail: Prisma.JsonValue,
  action?: string,
): Record<string, string | number | boolean | null> {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return {};
  const raw = detail as Record<string, unknown>;
  if (source === 'support' && action === 'workspace.diagnose') {
    const checks = z.array(z.object({ status: z.enum(['ok','warn','error','unknown']) })).min(1).safeParse(raw.checks);
    if (!checks.success) return {};
    const totals = { ok: 0, warn: 0, error: 0, unknown: 0 };
    for (const check of checks.data) totals[check.status]++;
    return totals;
  }
  const result: Record<string, string | number | boolean | null> = {};
  const putBool = (key: string) => { if (typeof raw[key] === 'boolean') result[key] = raw[key]; };
  const putInt = (key: string) => {
    if (typeof raw[key] === 'number' && Number.isSafeInteger(raw[key]) && raw[key] >= 0) result[key] = raw[key];
  };
  const putEnum = (key: string, allowed: Set<string>) => {
    if (typeof raw[key] === 'string' && allowed.has(raw[key])) result[key] = raw[key];
  };
  const putUuidOrNull = (key: string) => {
    if (raw[key] === null) result[key] = null;
    else if (typeof raw[key] === 'string' && uuidValue.safeParse(raw[key]).success) result[key] = raw[key].toLowerCase();
  };

  if (source === 'document') {
    putEnum('kind', directoryKinds);
    putEnum('state', documentStates);
    putBool('filtered');
    putBool('truncated');
    putBool('finance');
    putBool('canDiagnose');
    putBool('canCost');
    putInt('returned');
    putInt('count');
    putInt('incomplete');
    putInt('version');
    putInt('expectedVersion');
    putUuidOrNull('requestId');
    return result;
  }

  putEnum('reason', supportReasons);
  putEnum('before', supportStates);
  putEnum('after', supportStates);
  putEnum('admission', admissionStates);
  putEnum('status', workspaceStatuses);
  putBool('filtered');
  putBool('isolated');
  putInt('returned');
  putInt('version');
  putUuidOrNull('ownerId');
  putUuidOrNull('previousOwner');
  return result;
}

export type EvidenceScope = 'all' | 'ops' | 'sources' | 'storage' | 'cost';

@Injectable()
export class AdminEvidenceService {
  constructor(private readonly db: AdminDatabase, private readonly access: AdminAccessService) {}

  async costReport(actor: AdminActor, workspaceId: string, raw: unknown) {
    const parsed = qualityWindow.safeParse(raw);
    if (!parsed.success) throw new BadRequestException();
    const { from, to, taskRunId } = parsed.data;
    return this.db.$transaction(async tx => {
      await this.access.require(tx, actor, workspaceId, 'cost.read');
      if (taskRunId) await this.access.require(tx, actor, workspaceId, 'diagnose');
      const run = taskRunId ? await resolveRun(tx, workspaceId, taskRunId) : null;
      const now = new Date();
      const report = await readQualityCosts(tx, workspaceId, now, new Date(from), new Date(to), run);
      await this.access.require(tx, actor, workspaceId, 'cost.read');
      await tx.adminDocumentAudit.create({ data: { actor: actor.opsUserId, workspaceId,
        action: 'cost.report.read', detail: { from, to, taskRunId: taskRunId ?? null,
          returned: report.entries.length, truncated: report.truncated, incomplete: report.incomplete } } });
      return { workspaceId, asOf: now, from, to, run, ...report };
    });
  }

  async query(actor: AdminActor, workspaceId: string, query: string, scope: EvidenceScope = 'all') {
    return this.db.$transaction(async tx => {
      const workspace = (await this.access.list(tx, actor)).find(w => w.id === workspaceId);
      const canDiagnose = workspace?.actions.includes('diagnose') ?? false;
      const canCost = workspace?.actions.includes('cost.read') ?? false;
      const wantsOps = scope === 'ops' || scope === 'sources' || scope === 'storage';
      if (wantsOps && !canDiagnose) throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
      if (scope === 'cost' && !canCost) throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
      if (!canDiagnose && !canCost) throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
      const includeSources = canDiagnose && (scope === 'all' || scope === 'ops' || scope === 'sources');
      const includeStorage = canDiagnose && (scope === 'all' || scope === 'ops' || scope === 'storage');
      const includeCost = canCost && (scope === 'all' || scope === 'cost');
      await this.access.require(tx, actor, workspaceId, (includeSources || includeStorage) ? 'diagnose' : 'cost.read');
      const now = new Date();
      const q = query.toLowerCase();
      const matches = (id: string, name: string) => !q || id.toLowerCase().includes(q) || name.toLowerCase().includes(q);
      // Query each evidence category independently so a high volume in one category
      // (e.g., 101 sources) never truncates or hides older databases, backups or costs.
      const aliases = includeStorage
        ? Object.entries(resources).filter(([id, name]) => matches(id, name)).map(([id]) => id)
        : [];
      const sourceRows = includeSources ? await evidenceRows(tx, workspaceId, ['source'], q, now, []) : [];
      const databaseRows = includeStorage ? await evidenceRows(tx, workspaceId, ['database'], q, now, aliases) : [];
      const backupRows = includeStorage ? await evidenceRows(tx, workspaceId, ['backup'], q, now, aliases) : [];
      const costRows = includeCost ? await evidenceRows(tx, workspaceId, ['cost'], q, now, []) : [];
      const sourcePage = sourceRows.slice(0, 100);
      const databasePage = databaseRows.slice(0, 100);
      const backupPage = backupRows.slice(0, 100);
      const costPage = costRows.slice(0, 100);
      type Summary = ReturnType<typeof summarize>;
      type Inventory = { [K in keyof Summary]: K extends 'observedAt' | 'reference' | 'validUntil' ? Summary[K] | null : Summary[K] };
      const toInventory = (rows: AdminEvidence[]): Inventory[] => rows.map(r => summarize(r, now));
      const catalogue = (rows: AdminEvidence[], rawCount: number) => {
        const summaries = toInventory(rows);
        if (includeStorage && rawCount <= 100) for (const [id, name] of Object.entries(resources)) {
          if (matches(id, name) && !summaries.some(s => s.id === id)) {
            summaries.push({ id, label: name, status: 'unknown', isolated: false, reference: null,
              observedAt: null, validUntil: null, dataAt: null, owner: null, coverage: null, excluded: null,
              recovery: null, targetSeconds: null, actualSeconds: null, lossSeconds: null, drillAt: null });
          }
        }
        return summaries;
      };
      const costs = includeCost ? costPage.map(r => cost(r, now)) : [];
      const incomplete = costs.filter(c => !c).length;
      const truncated = sourceRows.length > 100 || databaseRows.length > 100 || backupRows.length > 100 || costRows.length > 100;
      await tx.adminDocumentAudit.create({ data: { workspaceId, actor: actor.opsUserId, action: 'evidence.read',
        detail: {
          finance: !canDiagnose && canCost, canDiagnose, canCost,
          filtered: Boolean(q), count: sourcePage.length + databasePage.length + backupPage.length + costPage.length,
          incomplete, truncated,
        } } });
      return { workspaceId, asOf: now, truncated, incomplete,
        sources: includeSources ? toInventory(sourcePage) : [],
        databases: includeStorage ? catalogue(databasePage, databaseRows.length) : [],
        backups: includeStorage ? catalogue(backupPage, backupRows.length) : [],
        costs: costs.filter(c => c !== null) };
    });
  }

  async audit(actor: AdminActor, workspaceId: string, query: string, filters: AuditFilters = {}) {
    return this.db.$transaction(async tx => {
      const scope = await this.access.require(tx, actor, workspaceId, 'audit.read');
      const q = query.trim().toLowerCase();
      const rows = await readAuditPage(tx, workspaceId, q, filters);
      const page = rows.slice(0, auditPageSize);
      const items = page.map(({ id, source, action, actorId, reference, requestId, taskRunId, createdAt, detail }) => {
        const summary = sanitizeAuditDetail(source, detail, action);
        return { id, source, action, actorId, reference, createdAt: createdAt.toISOString(), summary,
          requestId: typeof summary.requestId === 'string' ? summary.requestId : requestId, taskRunId };
      });
      const truncated = rows.length > auditPageSize;
      const last = page.at(-1);
      const nextCursor = truncated && last ? [last.pageStarted, last.cursorAt, last.id, last.source].join('~') : null;
      await tx.adminDocumentAudit.create({
        data: {
          workspaceId,
          actor: actor.opsUserId,
          action: 'audit.read',
          detail: { filtered: Boolean(q || filters.actorId || filters.originalId), returned: items.length, truncated },
        },
      });
      return {
        workspaceId,
        asOf: new Date(rows[0]?.pageStarted ?? Date.now()).toISOString(),
        readOnly: !scope.actions.includes('high_risk.emergency'),
        canEmergency: scope.actions.includes('high_risk.emergency'),
        previewLimit: auditPageSize,
        truncated,
        nextCursor,
        items,
      };
    });
  }
}
