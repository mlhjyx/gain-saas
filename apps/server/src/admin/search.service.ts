import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { readAcquisition } from './acquisition.service.js';
import { AdminDatabase } from './admin-database.js';
import { readLimits } from './engine-admin.client.js';
import { searchEvidence } from './evidence.service.js';
import type { SearchInput } from './search.controller.js';

type Tx = Prisma.TransactionClient;
type Grant = Awaited<ReturnType<AdminAccessService['list']>>[number];
type Scope = Pick<Grant, 'id' | 'name'> & { role?: string; status?: string };
type Hit = {
  kind: Exclude<SearchInput['kind'], 'all'>; id: string; label: string; workspaces: Scope[];
  status?: string; origin?: 'document' | 'acquisition'; isolated?: boolean; ambiguous?: boolean;
};
type Profile = { workspaceId: string; companyId: string };
type Member = { workspaceId: string; role: string; status: string };
type User = { userId: string; email: string; accountStatus: string; ambiguous: boolean; memberships: Member[] };
const scope = ({ id, name }: Grant): Scope => ({ id, name });
const batchSize = 8;
const includeIsolated = () => process.env.NODE_ENV === 'test';

// Paginate identities, never individual memberships. Even an out-of-range page carries the count.
async function users(tx: Tx, input: SearchInput, grants: Map<string, Grant>, offset: number, take: number) {
  const [result] = await tx.$queryRaw<{ total: number; rows: User[] }[]>`
    WITH members AS MATERIALIZED (
      SELECT * FROM public.admin_directory_people(${input.q}, ${input.workspaceId ?? null}::uuid)
      WHERE "workspaceId" = ANY(${[...grants.keys()]}::uuid[])
    ), ids AS MATERIALIZED (
      SELECT DISTINCT "userId" FROM members
    ), page AS (
      SELECT "userId" FROM ids ORDER BY "userId" LIMIT ${take} OFFSET ${offset}
    ), people AS (
      SELECT "userId", email, "accountStatus", bool_or(ambiguous) AS ambiguous,
        jsonb_agg(jsonb_build_object('workspaceId', "workspaceId", 'role', role, 'status', status)
          ORDER BY "workspaceId") AS memberships
      FROM members JOIN page USING ("userId")
      GROUP BY "userId", email, "accountStatus"
    )
    SELECT (SELECT count(*)::int FROM ids) AS total,
      coalesce(jsonb_agg(people ORDER BY "userId"), '[]'::jsonb) AS rows FROM people`;
  return {
    total: result.total,
    items: result.rows.map((row): Hit => ({
      kind: 'user', id: row.userId, label: row.email, status: row.accountStatus, ambiguous: row.ambiguous,
      workspaces: row.memberships.map(m => ({
        ...scope(grants.get(m.workspaceId)!), role: m.role, status: m.status,
      })),
    })),
  };
}

function profiles(tx: Tx, workspaceId?: string) {
  return tx.$queryRaw<Profile[]>`
    SELECT * FROM public.admin_directory_companies(${workspaceId ?? null}::uuid)
    ORDER BY "workspaceId"`;
}

function selectScopes(grants: Grant[], input: SearchInput) {
  const { kind, q, workspaceId, batch } = input;
  // Apply the action boundary before calculating any counts or pagination metadata.
  const scopes = grants.filter(g => {
    if (workspaceId && g.id !== workspaceId) return false;
    if (kind === 'all' || kind === 'workspace') return g.actions.includes('diagnose') || g.actions.includes('cost.read');
    return g.actions.includes(kind === 'cost' ? 'cost.read' : 'diagnose');
  });
  const diagnostic = scopes.filter(g => g.actions.includes('diagnose'));
  const finance = scopes.filter(g => g.actions.includes('cost.read'));
  const overview = kind === 'all' && !q;
  const batched = !overview && !(kind === 'all' && q.includes('@')) && !['workspace', 'user'].includes(kind) && !(kind === 'company' && !q);
  const start = (batch - 1) * batchSize;
  const selected = batched ? scopes.slice(start, start + batchSize) : [];
  const nextBatch = batched && scopes.length > start + batchSize ? batch + 1 : null;
  return { scopes, diagnostic, finance, overview, selected, nextBatch };
}

// One bounded fan-out outside database transactions. Only UUIDs can reach request lookup.
// A failed engine must not erase local identities or be interpreted as a negative match.
async function documentCandidates(actor: AdminActor, input: SearchInput, selected: Grant[], refs: Profile[]) {
  const { kind, q } = input;
  const requestId = (kind === 'request' || kind === 'all') && z.uuid().safeParse(q).success ? q : undefined;
  const wanted = new Set(refs.map(r => r.workspaceId));
  if (requestId || (kind === 'request' && !q)) for (const g of selected) if (g.actions.includes('diagnose')) wanted.add(g.id);
  const results = new Map<string, Awaited<ReturnType<typeof readLimits>>>();
  await Promise.all([...wanted].slice(0, batchSize).map(async id => {
    const result = await readLimits(actor.opsUserId, id, requestId).catch(() => null);
    if (result?.workspaceId === id) results.set(id, result);
  }));
  return { results, incomplete: results.size < wanted.size, requestId };
}

async function localMatches(tx: Tx, grant: Grant, input: SearchInput, now: Date) {
  const { q, kind } = input;
  const workspaceId = grant.id;
  const workspaces = [scope(grant)];
  const matches = (k: Hit['kind']) => kind === k || kind === 'all';
  const items: Hit[] = [];
  let truncated = false;
  const diagnose = grant.actions.includes('diagnose');
  const valid = !q || z.uuid().safeParse(q).success;
  // A case can be opened against a run before its request is linked. Reuse the
  // same scoped projection for global results and case-only searches.
  const linkedRuns: string[] = [];
  if (diagnose && valid && (matches('task') || matches('request') || (q && matches('case')))) {
    const page = await readAcquisition(tx, workspaceId, q);
    truncated ||= page.truncated;
    const seen = new Set<string>();
    for (const row of page.items) {
      if (q && row.requestId === q && row.taskRunId) linkedRuns.push(row.taskRunId);
      if (kind === 'case') continue;
      const isolated = row.evidence.some(e => e.isolated);
      if (matches('request') && row.requestId && (!q || q === row.requestId) && !seen.has(row.requestId)) {
        seen.add(row.requestId);
        items.push({ kind: 'request', origin: 'acquisition', id: row.requestId, label: '获客请求', workspaces, isolated });
      }
      const id = q || row.taskId;
      if (matches('task') && !seen.has(id) && (!q || [row.taskId, row.taskRunId, row.engineRunId, row.planId].includes(q))) {
        seen.add(id);
        items.push({ kind: 'task', id, label: q === row.planId ? '获客计划' :
          q && q !== row.taskId ? '获客运行' : '获客任务', workspaces, isolated });
      }
    }
  }
  if (diagnose && valid && matches('case')) {
    const rows = await tx.adminSupportCase.findMany({
      where: { workspaceId, ...(!includeIsolated() && { isolated: false }),
        ...(q && { OR: [{ id: q }, { taskRunId: { in: [q, ...linkedRuns] } }, { requestId: q }] }) },
      select: { id: true, state: true, isolated: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }], take: 101,
    });
    truncated ||= rows.length > 100;
    for (const row of rows.slice(0, 100)) items.push({
      kind: 'case', id: row.id, label: '跟进工单', status: row.state, isolated: row.isolated, workspaces,
    });
  }
  const kinds = (['cost', 'source', 'backup', 'database'] as const)
    .filter(k => matches(k) && (k === 'cost' ? grant.actions.includes('cost.read') : diagnose));
  if (kinds.length && q.length <= 128) {
    const result = await searchEvidence(tx, workspaceId, kinds, q, now);
    truncated ||= result.truncated;
    for (const item of result.items) items.push({ ...item, workspaces });
  }
  return { items, truncated };
}

@Injectable()
export class AdminSearchService {
  constructor(private readonly db: AdminDatabase, private readonly access: AdminAccessService) {}

  async search(actor: AdminActor, input: SearchInput) {
    const { q, kind, batch, page, workspaceId } = input;
    const pageSize = kind === 'company' && !q ? Math.min(input.pageSize, batchSize) : input.pageSize;
    const offset = (page - 1) * pageSize;
    const companySearch = kind === 'company' || (kind === 'all' && !!q && !q.includes('@'));
    const remote = companySearch || (kind === 'request' && (!q || z.uuid().safeParse(q).success));
    const initial = remote ? await this.db.$transaction(async tx => {
      const view = selectScopes(await this.access.list(tx, actor), input);
      const companies = companySearch && view.diagnostic.length ? await profiles(tx, workspaceId) : [];
      const within = kind === 'company' && !q ? view.diagnostic : view.selected;
      const ids = new Set(within.filter(g => g.actions.includes('diagnose')).map(g => g.id));
      const refs = companies.filter(c => ids.has(c.workspaceId));
      return { selected: view.selected, refs: q ? refs : refs.slice(offset, offset + pageSize) };
    }) : { selected: [], refs: [] };
    const documents = await documentCandidates(actor, input, initial.selected, initial.refs);

    return this.db.$transaction(async tx => {
      // Re-lock the session and every current grant after remote I/O. The actor version
      // covers assignment, role, account, expiry and workspace status changes.
      const view = selectScopes(await this.access.list(tx, actor), input);
      const { scopes, diagnostic, finance, selected, overview, nextBatch } = view;
      const grants = new Map(diagnostic.map(g => [g.id, g]));
      const observedAt = new Date();
      const hits: Hit[] = [];
      let truncated = documents.incomplete || nextBatch !== null || batch > 1;
      let openCases: number | null = null;
      let companies: number | null = null;
      let userCount: number | null = null;
      if (batch === 1 && (kind === 'workspace' || kind === 'all')) {
        for (const g of scopes) if (!q || g.id === q || g.name.toLowerCase().includes(q)) {
          hits.push({ kind: 'workspace', id: g.id, label: g.name, workspaces: [scope(g)] });
        }
      }
      if ((companySearch || overview) && diagnostic.length) {
        const refs = (await profiles(tx, workspaceId)).filter(c => grants.has(c.workspaceId));
        companies = new Set(refs.map(c => c.companyId)).size;
        if (companySearch) for (const ref of refs) {
          if (q && !selected.some(g => g.id === ref.workspaceId)) continue;
          const snapshot = documents.results.get(ref.workspaceId);
          const name = snapshot?.companies.find(c => c.companyId === ref.companyId)?.name.trim();
          if (!name && (q || (hits.length >= offset && hits.length < offset + pageSize))) truncated = true;
          const workspace = grants.get(ref.workspaceId)!;
          if (!q || ref.companyId === q || name?.toLowerCase().includes(q) || workspace.name.toLowerCase().includes(q)) {
            hits.push({ kind: 'company', id: ref.companyId, label: name || '建档企业名称未知',
              workspaces: [scope(workspace)], status: name ? undefined : 'unknown' });
          }
        }
      }
      if (overview && diagnostic.length) {
        if (diagnostic.length > 50) truncated = true;
        else openCases = 0;
      }
      const targets = overview && openCases !== null ? diagnostic : selected;
      for (const grant of targets) {
        // Only scoped grants from this same locked transaction can set the workspace RLS context.
        const id = grant.id;
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${id}, true)`;
        if (openCases !== null) {
          openCases += await tx.adminSupportCase.count({
            where: { workspaceId: id, state: { not: 'closed' }, ...(!includeIsolated() && { isolated: false }) },
          });
          continue;
        }
        const doc = documents.results.get(id);
        if (grant.actions.includes('diagnose') && documents.requestId && doc?.decision?.requestId === q) {
          hits.push({ kind: 'request', origin: 'document', id: q, label: '资料上传请求', workspaces: [scope(grant)] });
        }
        if (doc && !q && kind === 'request' && grant.actions.includes('diagnose')) {
          for (const row of doc.recent) hits.push({
            kind:'request', origin:'document', id:row.requestId, label:'资料上传请求', workspaces:[scope(grant)],
          });
        }
        const local = await localMatches(tx, grant, input, observedAt);
        hits.push(...local.items);
        truncated ||= local.truncated;
      }
      const items = hits.slice(offset, offset + pageSize);
      let total = hits.length;
      if (batch === 1 && (kind === 'user' || kind === 'all') && diagnostic.length) {
        const result = await users(tx, input, grants, Math.max(0, offset - hits.length), overview ? 0 : pageSize - items.length);
        if (!overview) total += result.total;
        items.push(...result.items);
        if (!q) userCount = result.total;
      }
      // No raw search terms, email addresses, user-entered labels or cross-workspace summaries in the audit.
      const audited = new Set(selected.map(g => g.id));
      for (const item of items) for (const w of item.workspaces) audited.add(w.id);
      // Non-batched reads can have no visible page. Keep one entry in a scope
      // authorized for this query, without writing to every grant counted.
      const anchor = diagnostic[0] ?? scopes[0];
      if (!audited.size && anchor) audited.add(anchor.id);
      for (const id of audited) {
        await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${id}, true)`;
        await tx.adminDocumentAudit.create({ data: {
          actor: actor.opsUserId, workspaceId: id, action: 'directory.read',
          detail: { kind, filtered: !!q, returned: items.filter(item => item.workspaces.some(w => w.id === id)).length },
        }, select: { id: true } });
      }
      await this.access.session(tx, actor);
      return {
        observedAt, items, page, pageSize, batch, nextBatch, total, hasMore: offset + pageSize < total, truncated,
        overview: { workspaces: scopes.length, diagnoseWorkspaces: diagnostic.length,
          costWorkspaces: finance.length, companies, users: userCount, openCases },
      };
    });
  }
}
