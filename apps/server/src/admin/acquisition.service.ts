import { BadRequestException, Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminDatabase } from './admin-database.js';

const reasons = {
  entitlement: ['本次申请没有适用的获客权益。', '核对合同适用空间、产品和有效期，付款记录不能代替权益。', '商务支持'],
  balance: ['本次申请可用余额不足。', '核对余额、冻结金额和结算回执，勿重复付款。', '账务支持'],
  permission: ['申请时该成员没有执行权限。', '请企业管理员核对当时的授权与当前成员资格。', '企业管理员'],
  capacity: ['本次任务触及技术额度。', '核对执行配额及恢复时间，勿引导重复购买。', '运行支持'],
  source_denied: ['来源许可不覆盖本次用途。', '核对市场和许可用途，仅可使用已获准的来源。', '数据合规'],
  source_failed: ['本次所需来源不可用。', '核对来源健康记录和其他可用证据，恢复后复查原任务。', '数据运维'],
  dispatch_unknown: ['派发后的受理结果仍待核实。', '核对原申请的受理回执和派发复核记录，禁止重发。', '派发复核'],
  other_rejection: ['已有明确拒绝回执。', '核对原计划确认记录和适用范围。', '获客支持'],
  conflict: ['同一申请的证据不一致。', '先对账原请求、受理与更正记录，禁止重发。', '派发复核'],
  unknown: ['当前证据不足以认定受阻原因。', '补查原请求和交付记录，不能据此重跑。', '获客支持'],
  none: ['已有受理记录和原成员销售端可见回执。', '核对原用户的本次交付与后续采纳情况。', null],
} as const;
type Reason = keyof typeof reasons;
const sources = {
  entitlement: 'contract', balance: 'billing', permission: 'identity', capacity: 'quota',
  source_denied: 'source_policy', source_failed: 'source_health',
  cost: 'billing', early_adopted: 'adoption', sales_visible: 'sales',
} as const;
type Fact = {
  kind: keyof typeof sources;
  value: string;
  requestId: string;
  version: string;
  reference: string;
  at: string;
  isolated: boolean;
};
type Evidence = Omit<Fact, 'kind' | 'value' | 'requestId'> & { kind: string; source: string };
type Attempt = {
  task_id: string; run_id: string | null; plan_id: string | null; engine_run_id: string | null;
  member_id: string | null; member_active: boolean; preflight_id: string | null;
  attempt: number | null; started_at: string | null; finished_at: string | null;
  status: string; dispatch_state: string | null; dispatch_version: number | null;
  next_check_at: string | null; claimed: boolean; error_code: string | null; late_rejection: string | null;
  late_accepted_at: string | null; facts: Fact[] | null;
  deliveries: number; deliveries_readable: boolean | null; delivered_at: string | null; projects: number; corrections: number;
};
type Projection = {
  observedAt: string;
  items: Attempt[];
  sales: { inboundOnly: number; multiProjectBuyers: number; corrections: number } | null;
};

function describe(a: Attempt, observedAt: string, trackedPurchases: boolean) {
  const facts = a.facts ?? [];
  const blocked = facts.find(f => f.value === 'blocked' || f.value === 'only_source_failed');
  const requests = new Set(facts.map(f => f.requestId));
  const receipt = a.dispatch_state === 'CONFIRMED' || a.dispatch_state === 'LATE_ACCEPTED';
  const refused = a.dispatch_state === 'REJECTED' || a.late_rejection !== null;
  const unresolved = ['DISPATCHING','VERIFYING','REVIEW','ABANDONED_UNVERIFIED'].includes(a.dispatch_state ?? '');
  // A historical run id, candidate event, ACK or terminal task status alone is not a managed receipt.
  const conflict = a.error_code === 'BINDING_CONFLICT' || requests.size > 1 ||
    (receipt && (!a.engine_run_id || refused || !!blocked)) ||
    (refused && !!a.engine_run_id) || (unresolved && !!blocked && !refused);
  const admission: 'accepted' | 'rejected' | 'unknown' = conflict ? 'unknown' :
    receipt ? 'accepted' : refused || (!!a.preflight_id && !!blocked) ? 'rejected' : 'unknown';
  const visible = facts.find(f => f.kind === 'sales_visible');
  const salesVisible = admission !== 'accepted' ? null : visible?.value === 'hidden' ? false :
    visible?.value === 'visible' && a.member_active && a.deliveries_readable && a.deliveries > 0 &&
      a.started_at !== null && a.delivered_at !== null &&
      Date.parse(visible.at) >= Math.max(Date.parse(a.started_at), Date.parse(a.delivered_at)) ? true : null;
  let reason: Reason = 'unknown';
  if (conflict) reason = 'conflict';
  else if (blocked) reason = blocked.kind as Reason;
  else if (refused) {
    if (a.error_code === 'REQUIRED_SOURCE_UNAVAILABLE') reason = 'source_failed';
    else if (a.error_code === 'FORBIDDEN') reason = 'permission';
    else reason = 'other_rejection';
  } else if (unresolved) reason = 'dispatch_unknown';
  else if (salesVisible) reason = 'none';

  const [summary, next, owner] = reasons[reason];
  const sample = facts.some(f => f.isolated);
  let explanation: string = summary;
  if (reason === 'other_rejection' && a.error_code === 'SOURCE_SCOPE_UNPROVEN') {
    explanation = '现有证据无法证明来源覆盖本次范围。';
  } else if (reason === 'source_failed' && blocked?.value === 'only_source_failed') {
    explanation = '本次唯一可用来源已失效。';
  } else if (reason === 'unknown' && admission === 'accepted') {
    explanation = salesVisible === false ? '已受理，原成员尚不可见。' : '已受理，尚无充分的原成员销售端可见证据。';
  }
  const evidence: Evidence[] = facts.map(f => ({
    kind: f.kind === 'source_failed' && f.value === 'partial' ? 'partial_source_failure' : f.kind,
    source: sources[f.kind], reference: f.reference, at: f.at, version: f.version, isolated: f.isolated,
  }));
  if (a.run_id) {
    evidence.push({
      kind: a.error_code ?? a.dispatch_state ?? 'legacy_run', source: 'task_run',
      reference: a.run_id, at: a.late_accepted_at ?? a.finished_at ?? observedAt,
      version: String(a.dispatch_version), isolated: false,
    });
    if (a.late_rejection) evidence.push({
      kind: 'late_rejection', source: 'audit_log', reference: a.run_id,
      at: a.late_rejection, version: String(a.dispatch_version), isolated: false,
    });
  }
  if (a.engine_run_id && a.delivered_at) evidence.push({
    kind: 'delivery', source: 'followup_delivery', reference: a.engine_run_id,
    at: a.delivered_at, version: '1', isolated: false,
  });
  const cost = facts.find(f => f.kind === 'cost')?.value;
  const adopted = facts.find(f => f.kind === 'early_adopted');
  const linked = admission === 'accepted' && a.deliveries > 0;
  return {
    taskId: a.task_id, taskRunId: a.run_id, planId: a.plan_id, engineRunId: a.engine_run_id,
    memberId: a.member_id, requestId: requests.size === 1 ? facts[0].requestId : null,
    attempt: a.attempt, startedAt: a.started_at, finishedAt: a.finished_at, status: a.status,
    dispatch: a.dispatch_state, admission, reason,
    explanation: (sample ? '【隔离演练】' : '') + explanation, next,
    owner: a.claimed && unresolved ? '派发复核（已认领）' : owner, reviewAt: a.next_check_at,
    cost: !conflict && (cost === 'charged' || cost === 'not_charged' || cost === 'pending') ? cost : 'unknown',
    salesVisible, earlyAdopted: admission === 'accepted' && adopted ? Number(adopted.value) : null,
    deliveries: linked ? a.deliveries : null, projects: linked && trackedPurchases ? a.projects : null,
    corrections: linked && trackedPurchases ? a.corrections : null, evidence,
  };
}

/** For reuse by support cases after access.require in the same audited transaction. */
export async function readAcquisition(tx: Prisma.TransactionClient, workspaceId: string, query: string) {
  if (typeof query !== 'string' || (query !== '' && !z.uuid().safeParse(query).success)) {
    throw new BadRequestException({ code: 'ACQUISITION_REFERENCE_INVALID' });
  }
  await tx.$executeRaw`SELECT set_config('app.admin_acquisition_test', ${process.env.NODE_ENV === 'test' ? 'on' : 'off'}, true)`;
  const [row] = await tx.$queryRaw<{ result: Projection }[]>`
    SELECT public.admin_acquisition_read(${workspaceId}::uuid, ${query || null}::uuid) AS result`;
  const { observedAt, items, sales } = row.result;
  return {
    workspaceId, observedAt, truncated: items.length > 20,
    items: items.slice(0, 20).map(a => describe(a, observedAt, sales !== null)), sales,
  };
}

@Injectable()
export class AdminAcquisitionService {
  constructor(private readonly db: AdminDatabase, private readonly access: AdminAccessService) {}

  query(actor: AdminActor, workspaceId: string, query: string) {
    return this.db.$transaction(async tx => {
      await this.access.require(tx, actor, workspaceId, 'diagnose');
      const result = await readAcquisition(tx, workspaceId.toLowerCase(), query);
      await this.access.require(tx, actor, workspaceId, 'diagnose');
      await tx.adminDocumentAudit.create({ data: {
        actor: actor.opsUserId, workspaceId, action: 'acquisition.read',
        detail: { reference: query || null, returned: result.items.length, truncated: result.truncated },
      } });
      return result;
    });
  }
}
