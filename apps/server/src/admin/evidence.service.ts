import { ForbiddenException, Injectable } from '@nestjs/common';
import type { AdminEvidence, Prisma } from '@prisma/client';
import { z } from 'zod';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminDatabase } from './admin-database.js';
import { replayAttemptCosts } from './attempt-cost.js';

const resources = {
  engine: '引擎库', saas: 'SaaS 主库', channels: '渠道库', workflows: '工作流历史',
  objects: '主对象存储', media: '渠道对象存储', patents: '专利原料和索引代次', models: '模型目录与账单',
};
const reference = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const currency = z.strictObject({ currency: z.string().regex(/^[A-Z]{3}$/),
  units: z.string().regex(/^(0|[1-9][0-9]{0,38})$/), scale: z.int().min(0).max(18) });
const account = { provider: reference, accountId: reference, requestId: reference.nullable() };
const snapshot = z.strictObject({
  executionId: reference,
  attempts: z.array(z.strictObject({ ...account, attemptId: reference, estimate: currency.optional() })).min(1).max(500),
  deliveryIds: z.array(reference).max(500),
  receipts: z.array(z.strictObject({ ...account, billId: reference.nullable().transform(v => v ?? ''), lineId: reference.nullable().transform(v => v ?? ''),
    amount: currency.nullable() })).max(1000),
  contract: z.strictObject({ priceVersion: reference.nullable(), receivable: currency }).optional(),
});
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

const auditSummaryKeys = new Set([
  'kind', 'filtered', 'returned', 'before', 'after', 'version', 'state', 'reason',
  'finance', 'canDiagnose', 'canCost', 'count', 'incomplete', 'requestId', 'truncated',
  'ownerId', 'previousOwner', 'admission', 'isolated', 'expectedVersion',
]);

function sanitizeAuditDetail(detail: Prisma.JsonValue): Record<string, string | number | boolean | null> {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return {};
  const result: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(detail)) {
    if (!auditSummaryKeys.has(key)) continue;
    if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      result[key] = value;
    }
  }
  return result;
}

@Injectable()
export class AdminEvidenceService {
  constructor(private readonly db: AdminDatabase, private readonly access: AdminAccessService) {}

  async query(actor: AdminActor, workspaceId: string, query: string) {
    return this.db.$transaction(async tx => {
      const workspace = (await this.access.list(tx, actor)).find(w => w.id === workspaceId);
      const canDiagnose = workspace?.actions.includes('diagnose') ?? false;
      const canCost = workspace?.actions.includes('cost.read') ?? false;
      if (!canDiagnose && !canCost) throw new ForbiddenException({ code: 'ADMIN_ACCESS_DENIED' });
      await this.access.require(tx, actor, workspaceId, canDiagnose ? 'diagnose' : 'cost.read');
      const now = new Date();
      const q = query.toLowerCase();
      const matches = (id: string, name: string) => !q || id.toLowerCase().includes(q) || name.toLowerCase().includes(q);
      // Filter on the latest version. Never surface a superseded state just because its old label matched.
      const kinds = [
        ...(canDiagnose ? ['source', 'database', 'backup'] : []),
        ...(canCost ? ['cost'] : []),
      ];
      const aliases = canDiagnose
        ? Object.entries(resources).filter(([id, name]) => matches(id, name)).map(([id]) => id)
        : [];
      const rows = await evidenceRows(tx, workspaceId, kinds, q, now, aliases);
      const page = rows.slice(0, 100);
      type Summary = ReturnType<typeof summarize>;
      type Inventory = { [K in keyof Summary]: K extends 'observedAt' | 'reference' | 'validUntil' ? Summary[K] | null : Summary[K] };
      const list = (kind: string): Inventory[] => page.filter(r => r.kind === kind).map(r => summarize(r, now));
      const catalogue = (kind: string) => {
        const summaries = list(kind);
        if (canDiagnose && rows.length <= 100) for (const [id, name] of Object.entries(resources)) {
          if (matches(id, name) && !summaries.some(s => s.id === id)) {
            summaries.push({ id, label: name, status: 'unknown', isolated: false, reference: null,
              observedAt: null, validUntil: null, dataAt: null, owner: null, coverage: null, excluded: null,
              recovery: null, targetSeconds: null, actualSeconds: null, lossSeconds: null, drillAt: null });
          }
        }
        return summaries;
      };
      const costs = canCost ? page.filter(r => r.kind === 'cost').map(r => cost(r, now)) : [];
      const incomplete = costs.filter(c => !c).length;
      await tx.adminDocumentAudit.create({ data: { workspaceId, actor: actor.opsUserId, action: 'evidence.read',
        detail: { finance: !canDiagnose && canCost, canDiagnose, canCost, filtered: Boolean(q), count: page.length, incomplete } } });
      return { workspaceId, asOf: now, truncated: rows.length > 100, incomplete,
        sources: canDiagnose ? list('source') : [],
        databases: canDiagnose ? catalogue('database') : [],
        backups: canDiagnose ? catalogue('backup') : [],
        costs: costs.filter(c => c !== null) };
    });
  }

  async audit(actor: AdminActor, workspaceId: string, query: string) {
    return this.db.$transaction(async tx => {
      const scope = await this.access.require(tx, actor, workspaceId, 'audit.read');
      const now = new Date();
      const q = query.trim().toLowerCase();
      const isUuid = z.uuid().safeParse(q).success;
      const docWhere: Prisma.AdminDocumentAuditWhereInput = {
        workspaceId,
        ...(q ? isUuid
          ? { OR: [{ id: q }, { actor: q }, { operationId: q }] }
          : { action: { contains: q, mode: 'insensitive' } } : {}),
      };
      const supportWhere: Prisma.AdminSupportAuditWhereInput = {
        workspaceId,
        ...(q ? isUuid
          ? { OR: [{ id: q }, { actorId: q }, { caseId: q }] }
          : { action: { contains: q, mode: 'insensitive' } } : {}),
      };
      const docRows = await tx.adminDocumentAudit.findMany({
        where: docWhere,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 51,
      });
      const supportRows = await tx.adminSupportAudit.findMany({
        where: supportWhere,
        orderBy: [{ at: 'desc' }, { id: 'desc' }],
        take: 51,
      });
      const combined = [
        ...docRows.slice(0, 50).map(row => ({
          id: row.id,
          source: 'document' as const,
          action: row.action,
          actorId: row.actor,
          reference: row.operationId,
          createdAt: row.createdAt.toISOString(),
          summary: sanitizeAuditDetail(row.detail),
        })),
        ...supportRows.slice(0, 50).map(row => ({
          id: row.id,
          source: 'support' as const,
          action: row.action,
          actorId: row.actorId,
          reference: row.caseId,
          createdAt: row.at.toISOString(),
          summary: sanitizeAuditDetail(row.detail),
        })),
      ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
      const items = combined.slice(0, 50);
      const truncated = docRows.length > 50 || supportRows.length > 50 || combined.length > 50;
      await tx.adminDocumentAudit.create({
        data: {
          workspaceId,
          actor: actor.opsUserId,
          action: 'audit.read',
          detail: { filtered: Boolean(q), returned: items.length, truncated },
        },
      });
      return {
        workspaceId,
        asOf: now.toISOString(),
        readOnly: !scope.actions.includes('high_risk.emergency'),
        canEmergency: scope.actions.includes('high_risk.emergency'),
        truncated,
        items,
      };
    });
  }
}
