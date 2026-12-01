import { Injectable } from '@nestjs/common';
import { PrismaService } from '../shared/prisma.service.js';
import { modificationDistance } from './campaign-plan-diff.js';

/**
 * Campaign 指标查询层（M2.2 设计 §5，D-M2.2-e：四指标现算，不建新事实表）。
 *
 * 口径钉死（与设计逐条对应）：
 *  - 审批通过率 = APPROVED / (APPROVED + DECLINED + EXPIRED)，按 workspace×campaign×周；
 *    PENDING 且已过 expiresAt 的审批按既有惰性投影口径计为 EXPIRED（与 decide 路径一致）。
 *  - 历史规划成本只读 SaaS 决策轨迹，缺少记录时返回 pending。
 *  - 人工修改距离 = 批准 revision 与**首稿**（最小 revision_no）的叶子字段 diff 数；
 *    0 表示零修改通过（D-M2.2-c 结构距离）。
 *  - 重规划轮次分布 = 每个 campaign 的 `decision_type='campaign.replan'` 轨迹行数，
 *    分桶 0/1/2/3+（引擎侧 M2.2-1 开始写行前恒为 0）。
 *  - 回复/会议率：预留（步 12 归因），不实现。
 *
 * 仅运营域使用（OpsController 的 OpsGuard 之后）；租户接口不可达。
 */

export interface CampaignMetricsQuery {
  readonly workspaceId?: string;
  readonly from: Date;
  readonly to: Date;
  readonly now?: Date;
}

export interface WeeklyApprovalBucket {
  readonly weekStart: string;
  readonly approved: number;
  readonly declined: number;
  readonly expired: number;
  readonly pending: number;
  readonly approvalRate: number | null;
}

export interface CampaignCostStatus {
  readonly status: 'ok' | 'pending';
  readonly source: 'campaign_decision_trace' | null;
  readonly totalCostMicros: number | null;
  readonly costPerApprovedPlanMicros: number | null;
  readonly reason?: string;
}

export interface CampaignMetricsResult {
  readonly generatedAt: string;
  readonly window: { readonly from: string; readonly to: string };
  readonly workspaceId: string | null;
  readonly approvals: {
    readonly approved: number;
    readonly declined: number;
    readonly expired: number;
    readonly pending: number;
    readonly approvalRate: number | null;
    readonly rateDenominator: number;
  };
  readonly weekly: readonly WeeklyApprovalBucket[];
  readonly modification: {
    readonly approvedPlans: number;
    readonly meanDistance: number | null;
    readonly zeroDistanceCount: number;
    readonly perCampaign: readonly { campaignId: string; distance: number }[];
  };
  readonly replans: {
    readonly distribution: { rounds0: number; rounds1: number; rounds2: number; rounds3plus: number };
    readonly perCampaign: readonly { campaignId: string; rounds: number }[];
  };
  readonly cost: CampaignCostStatus;
  readonly replyMeetingRate: { readonly status: 'reserved'; readonly note: string };
}

type ApprovalRow = {
  id: string;
  revisionId: string;
  state: string;
  decidedAt: Date | null;
  expiresAt: Date;
  createdAt: Date;
  revision: { campaignId: string };
};

type RevisionRow = { id: string; campaignId: string; revisionNo: number; plan: unknown };

type TraceRow = { campaignId: string | null; costActualMicros: bigint | null };

/** UTC 周一起点（周桶键）。 */
export function utcWeekStart(date: Date): Date {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay(); // 0=Sun
  const diff = (day + 6) % 7;
  return new Date(d.getTime() - diff * 24 * 60 * 60 * 1000);
}

function effectiveState(row: ApprovalRow, now: Date): 'APPROVED' | 'DECLINED' | 'EXPIRED' | 'PENDING' {
  if (row.state === 'PENDING' && row.expiresAt <= now) return 'EXPIRED';
  if (row.state === 'APPROVED' || row.state === 'DECLINED' || row.state === 'EXPIRED') return row.state;
  return 'PENDING';
}

function weekIndexKey(date: Date): string {
  return utcWeekStart(date).toISOString();
}

@Injectable()
export class OpsCampaignMetricsService {
  constructor(private readonly prisma: PrismaService) {}

  async campaignMetrics(query: CampaignMetricsQuery): Promise<CampaignMetricsResult> {
    const now = query.now ?? new Date();
    const { from, to } = query;

    let approvals: ApprovalRow[];
    let traces: TraceRow[];
    let modification: CampaignMetricsResult['modification'];

    if (query.workspaceId) {
      const scoped = await this.prisma.withWorkspace(query.workspaceId, async (tx) => {
        const approvalRows = (await tx.campaignApproval.findMany({
          where: { workspaceId: query.workspaceId, createdAt: { gte: from, lt: to } },
          select: {
            id: true,
            revisionId: true,
            state: true,
            decidedAt: true,
            expiresAt: true,
            createdAt: true,
            revision: { select: { campaignId: true } },
          },
        })) as ApprovalRow[];
        const approvedRevs = approvalRows.filter((row) => effectiveState(row, now) === 'APPROVED');
        const mod = await this.modificationDistance(approvedRevs, {
          loadByIds: (revisionIds) =>
            tx.campaignRevision.findMany({
              where: { id: { in: revisionIds } },
              select: { id: true, campaignId: true, revisionNo: true, plan: true },
            }) as Promise<RevisionRow[]>,
          loadByCampaigns: (campaignIds) =>
            tx.campaignRevision.findMany({
              where: { campaignId: { in: campaignIds } },
              select: { id: true, campaignId: true, revisionNo: true, plan: true },
            }) as Promise<RevisionRow[]>,
        });
        const traceRows = (await tx.campaignDecisionTrace.findMany({
          where: { decisionType: 'campaign.replan', workspaceId: query.workspaceId, createdAt: { gte: from, lt: to } },
          select: { campaignId: true, costActualMicros: true },
        })) as TraceRow[];
        return { approvalRows, mod, traceRows };
      });
      approvals = scoped.approvalRows;
      modification = scoped.mod;
      traces = scoped.traceRows;
    } else {
      const rawApprovals = await this.prisma.$queryRaw<
        Array<{
          id: string;
          revision_id: string;
          state: string;
          decided_at: Date | null;
          expires_at: Date;
          created_at: Date;
          campaign_id: string;
        }>
      >`SELECT id, revision_id, state, decided_at, expires_at, created_at, campaign_id FROM public.app_ops_campaign_approvals(NULL::uuid, ${from}, ${to})`;
      approvals = rawApprovals.map((row) => ({
        id: row.id,
        revisionId: row.revision_id,
        state: row.state,
        decidedAt: row.decided_at,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
        revision: { campaignId: row.campaign_id },
      }));
      const approvedRevs = approvals.filter((row) => effectiveState(row, now) === 'APPROVED');
      modification = await this.modificationDistance(approvedRevs, {
        loadByIds: async (revisionIds) => {
          const rows = await this.prisma.$queryRaw<
            Array<{ id: string; campaign_id: string; revision_no: number; plan: unknown }>
          >`SELECT id, campaign_id, revision_no, plan FROM public.app_ops_campaign_revisions_by_ids(${revisionIds}::uuid[])`;
          return rows.map((r) => ({ id: r.id, campaignId: r.campaign_id, revisionNo: r.revision_no, plan: r.plan }));
        },
        loadByCampaigns: async (campaignIds) => {
          const rows = await this.prisma.$queryRaw<
            Array<{ id: string; campaign_id: string; revision_no: number; plan: unknown }>
          >`SELECT id, campaign_id, revision_no, plan FROM public.app_ops_campaign_revisions_by_campaigns(${campaignIds}::uuid[])`;
          return rows.map((r) => ({ id: r.id, campaignId: r.campaign_id, revisionNo: r.revision_no, plan: r.plan }));
        },
      });
      const rawTraces = await this.prisma.$queryRaw<
        Array<{ campaign_id: string | null; cost_actual_micros: bigint | null }>
      >`SELECT campaign_id, cost_actual_micros FROM public.app_ops_campaign_replan_traces(NULL::uuid, ${from}, ${to})`;
      traces = rawTraces.map((row) => ({
        campaignId: row.campaign_id,
        costActualMicros: row.cost_actual_micros,
      }));
    }

    const buckets = new Map<string, { approved: number; declined: number; expired: number; pending: number }>();
    const totals = { approved: 0, declined: 0, expired: 0, pending: 0 };
    for (const row of approvals) {
      const state = effectiveState(row, now);
      const stamp = row.decidedAt ?? (state === 'EXPIRED' ? row.expiresAt : row.createdAt);
      const key = weekIndexKey(stamp);
      const bucket = buckets.get(key) ?? { approved: 0, declined: 0, expired: 0, pending: 0 };
      if (state === 'APPROVED') bucket.approved += 1;
      else if (state === 'DECLINED') bucket.declined += 1;
      else if (state === 'EXPIRED') bucket.expired += 1;
      else bucket.pending += 1;
      buckets.set(key, bucket);
    }
    for (const row of approvals) {
      const state = effectiveState(row, now);
      if (state === 'APPROVED') totals.approved += 1;
      else if (state === 'DECLINED') totals.declined += 1;
      else if (state === 'EXPIRED') totals.expired += 1;
      else totals.pending += 1;
    }
    const rateDenominator = totals.approved + totals.declined + totals.expired;
    const rate = (n: number, d: number): number | null => (d === 0 ? null : Math.round((n / d) * 10000) / 10000);
    const weekly: WeeklyApprovalBucket[] = [...buckets.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([weekStart, b]) => ({
        weekStart,
        approved: b.approved,
        declined: b.declined,
        expired: b.expired,
        pending: b.pending,
        approvalRate: rate(b.approved, b.approved + b.declined + b.expired),
      }));

    // 重规划轮次：campaign.replan 轨迹行按 campaign 计数。
    const roundsByCampaign = new Map<string, number>();
    for (const trace of traces) {
      if (typeof trace.campaignId !== 'string') continue;
      roundsByCampaign.set(trace.campaignId, (roundsByCampaign.get(trace.campaignId) ?? 0) + 1);
    }
    const campaignIds = new Set<string>();
    for (const row of approvals) campaignIds.add(row.revision.campaignId);
    for (const id of roundsByCampaign.keys()) campaignIds.add(id);
    const perCampaign = [...campaignIds]
      .sort()
      .map((campaignId) => ({ campaignId, rounds: roundsByCampaign.get(campaignId) ?? 0 }));
    const distribution = { rounds0: 0, rounds1: 0, rounds2: 0, rounds3plus: 0 };
    for (const entry of perCampaign) {
      if (entry.rounds <= 0) distribution.rounds0 += 1;
      else if (entry.rounds === 1) distribution.rounds1 += 1;
      else if (entry.rounds === 2) distribution.rounds2 += 1;
      else distribution.rounds3plus += 1;
    }

    const cost = this.costStatus(traces, totals.approved);

    return {
      generatedAt: now.toISOString(),
      window: { from: from.toISOString(), to: to.toISOString() },
      workspaceId: query.workspaceId ?? null,
      approvals: { ...totals, approvalRate: rate(totals.approved, rateDenominator), rateDenominator },
      weekly,
      modification,
      replans: { distribution, perCampaign },
      cost,
      replyMeetingRate: { status: 'reserved', note: '等待步 12 outcome 归因接入（设计 §5 预留）' },
    };
  }

  private async modificationDistance(
    approvedRevisions: ApprovalRow[],
    loader: {
      loadByIds: (revisionIds: string[]) => Promise<RevisionRow[]>;
      loadByCampaigns: (campaignIds: string[]) => Promise<RevisionRow[]>;
    },
  ): Promise<CampaignMetricsResult['modification']> {
    if (approvedRevisions.length === 0) {
      return { approvedPlans: 0, meanDistance: null, zeroDistanceCount: 0, perCampaign: [] };
    }
    const revisionIds = [...new Set(approvedRevisions.map((row) => row.revisionId))];
    const revisions = await loader.loadByIds(revisionIds);
    const campaignIds = [...new Set(revisions.map((row) => row.campaignId))];
    const allRevisions = await loader.loadByCampaigns(campaignIds);
    const firstByCampaign = new Map<string, RevisionRow>();
    for (const revision of allRevisions) {
      const current = firstByCampaign.get(revision.campaignId);
      if (!current || revision.revisionNo < current.revisionNo) {
        firstByCampaign.set(revision.campaignId, revision);
      }
    }
    const perCampaign: { campaignId: string; distance: number }[] = [];
    let sum = 0;
    let zero = 0;
    for (const revision of revisions) {
      const first = firstByCampaign.get(revision.campaignId);
      if (!first) continue;
      const distance = modificationDistance(first.plan, revision.plan);
      perCampaign.push({ campaignId: revision.campaignId, distance });
      sum += distance;
      if (distance === 0) zero += 1;
    }
    perCampaign.sort((a, b) => (a.campaignId < b.campaignId ? -1 : 1));
    return {
      approvedPlans: perCampaign.length,
      meanDistance: perCampaign.length === 0 ? null : Math.round((sum / perCampaign.length) * 100) / 100,
      zeroDistanceCount: zero,
      perCampaign,
    };
  }

  private costStatus(traces: TraceRow[], approvedCount: number): CampaignCostStatus {
    const traceCosts = traces.filter((row) => row.costActualMicros !== null);
    if (traceCosts.length > 0) {
      const total = traceCosts.reduce((acc, row) => acc + Number(row.costActualMicros), 0);
      return {
        status: 'ok',
        source: 'campaign_decision_trace',
        totalCostMicros: total,
        costPerApprovedPlanMicros: approvedCount > 0 ? Math.round(total / approvedCount) : null,
      };
    }
    return {
      status: 'pending',
      source: null,
      totalCostMicros: null,
      costPerApprovedPlanMicros: null,
      reason: '此时间段没有 SaaS 规划成本记录',
    };
  }
}
