import { QualityReportService } from './quality-report.service.js';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { OpsAttributionService } from '../ops/ops-attribution.service.js';
import { OpsService } from '../ops/ops.service.js';
import { OpsAlertsService, type OpsAlertItem } from '../ops/ops-alerts.service.js';
import { OpsCampaignMetricsService } from '../ops/ops-campaign-metrics.service.js';
import { EventQuarantineService } from '../ops/event-quarantine.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OperationsRead, OperationsExport, OperationsWrite } from '../shared/admin-operations.js';

const DAY = 86_400_000;
const invalid = () => new BadRequestException({ error: { code: 'OPERATIONS_INVALID_FILTER' } });
type Row = Record<string, unknown>;
function object(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
}
function visible(row: Row, fields: string[]): Row {
  return Object.fromEntries(fields.map((k) => [k, row[k]]));
}
function accountHint(address: unknown) {
  if (typeof address !== 'string') return null;
  const index = address.lastIndexOf('@');
  return index > 0 && index < address.length - 1 ? address.slice(0, 1) + '***' + address.slice(index) : null;
}
function safeCode(value: unknown) {
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : null;
}

type Coverage = Awaited<ReturnType<OpsAlertsService['evaluateWithCoverage']>>['coverage'];

function alertSummary(item: OpsAlertItem, coverage: Coverage) {
  if (item.code === 'OUTREACH_DELIVERABILITY_HEALTH' && item.severity === 'OK') {
    return coverage.successful ? '已读取的企业中未发现信箱或外发熔断异常。' : '没有可用的企业样本。';
  }
  if (item.code !== 'RUNTIME_ENGINE_AND_QUEUES') return item.summary;
  if (item.severity === 'OK' && (coverage.unavailable || coverage.atLimit || !coverage.successful)) {
    return coverage.successful
      ? '引擎和进程心跳正常。已读取的企业中未发现外发积压。'
      : '引擎和进程心跳正常。没有可用的企业样本，无法判断外发积压。';
  }
  if (item.severity === 'WARN' && !coverage.successful) {
    return item.summary + '。没有可用的企业样本，无法判断外发积压。';
  }
  if (item.severity !== 'CRITICAL') return item.summary;
  // The legacy engine readiness message can contain a raw network exception.
  return [
    item.metric.engineReady === false ? '引擎未就绪' : '',
    Array.isArray(item.metric.staleWorkerRoles) && item.metric.staleWorkerRoles.length
      ? '运行进程心跳缺失或超时'
      : '',
    Number(item.metric.stuckSendJobsCount) > 0
      ? '外发任务积压 ' + Number(item.metric.stuckSendJobsCount) + ' 笔'
      : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

// The legacy task's stats also contain free-form input. Keep only the counters
// used by the operator to determine where searches stopped.
function queryLoss(stats: unknown) {
  const loss = object(object(stats).queryLoss);
  const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);
  const reasons = (values: unknown) =>
    Object.entries(object(values)).flatMap(([code, value]) => {
      const n = count(value);
      return safeCode(code) && n ? [{ code, count: n }] : [];
    });
  if (!Object.keys(loss).length) return null;
  const sources = Array.isArray(loss.bySource) ? loss.bySource : [];
  return {
    abandoned: count(loss.abandonedQueries),
    sources: sources.map((value) => {
      const row = object(value);
      const rate = object(row.rateLimitDeferrals);
      return {
        source:
          typeof row.sourceClass === 'string' && /^[a-z0-9_]{1,64}$/.test(row.sourceClass) ? row.sourceClass : null,
        abandoned: reasons(row.abandoned),
        skipped: reasons(row.skipped),
        empty: reasons(row.zeroYield),
        requeued: reasons(rate.requeued),
        recovered: count(rate.recovered),
        dropped: count(rate.dropped),
      };
    }),
  };
}

@Injectable()
export class AdminBridgeOperationsService {
  constructor(
    private readonly db: PrismaService,
    private readonly ops: OpsService,
    private readonly alerts: OpsAlertsService,
    private readonly metrics: OpsCampaignMetricsService,
    private readonly attribution: OpsAttributionService,
    private readonly events: EventQuarantineService,
    private readonly quality: QualityReportService,
  ) {}

  private async workspace(workspaceId: string) {
    const workspace = await this.db.withWorkspace(workspaceId, (tx) =>
      tx.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true, status: true, statusNote: true },
      }),
    );
    if (!workspace || (workspace.status === 'ARCHIVED' && workspace.statusNote === 'PURGED')) {
      throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND' } });
    }
  }

  async read(actorId: string, cmd: OperationsRead): Promise<unknown> {
    if ('workspaceId' in cmd) await this.workspace(cmd.workspaceId);
    switch (cmd.op) {
      case 'quality': return this.quality.read(cmd);
      case 'overview': {
        const data = await this.ops.overview();
        // Exclude connection strings, raw process details, exceptions and opaque settings.
        const availability = (x: unknown) => (typeof x === 'boolean' ? x : null);
        return {
          engineReady: availability(data.engine.ready),
          engineReachable: availability(data.engine.reachable),
          databaseReady: availability(object(data.db).ok),
          schemaReady: availability(data.probe.ok),
          schedulerReady: availability(data.redLights.temporal.reachable),
          deadDeliveries: data.redLights.deadDeliveries >= 0 ? data.redLights.deadDeliveries : null,
          providers: data.providersByStatus,
          sources: data.sourcesByStatus,
          fetches: data.fetchStats24h,
          failedFetches: data.failedFetches.map((x) => visible(x, ['id', 'source_key', 'label', 'started_at'])),
          sanctions: data.sanctions.map((x) =>
            visible(x, ['key', 'label', 'status', 'last_refreshed_at', 'last_fetch_status', 'record_count']),
          ),
          leases: data.leases.map((x) => visible(x, ['role', 'state', 'last_seen_at'])),
        };
      }
      case 'alerts': {
        const { report, coverage } = await this.alerts.evaluateWithCoverage();
        return {
          coverage,
          status: report.status,
          checkedAt: report.checkedAt,
          counts: report.counts,
          alerts: report.alerts.map((item) => ({
            code: item.code,
            title: item.title,
            severity: item.severity,
            summary: alertSummary(item, coverage),
            remediation: item.remediation,
          })),
        };
      }
      case 'users': {
        const rows = await this.ops.users(cmd.query.q, true);
        const users = rows.map((row) => ({
          ...visible(row, [
            'id',
            'status',
            'createdAt',
            'activeSessions',
            'lastSeenAt',
            'updatedAt',
            'canReactivate',
          ]),
          email: accountHint(row.email),
          workspaces: Array.isArray(row.workspaces)
            ? row.workspaces.map((m) => visible(object(m), ['id', 'name', 'role']))
            : [],
        }));
        await this.db.auditLog.create({
          data: {
            actorId,
            realm: 'ops',
            action: 'admin.platform.users.read',
            detail: { filtered: Boolean(cmd.query.q), returned: users.length },
          },
        });
        return users;
      }
      case 'reconcile': {
        const { complete, summary, onlyInSaas, onlyInEngine, nameMismatches } = await this.ops.reconcileWorkspaces();
        return { complete, summary, onlyInSaas, onlyInEngine, nameMismatches };
      }
      case 'campaign-metrics': {
        const { workspaceId } = cmd.query;
        if (workspaceId) await this.workspace(workspaceId);
        const to = cmd.query.to ? new Date(cmd.query.to) : new Date();
        const from = cmd.query.from ? new Date(cmd.query.from) : new Date(to.getTime() - 28 * DAY);
        if (!Number.isFinite(+from) || !Number.isFinite(+to) || from >= to || +to - +from > 365 * DAY)
          throw invalid();
        return this.metrics.campaignMetrics({ from, to, ...(workspaceId ? { workspaceId } : {}) });
      }
      case 'attribution':
        return this.attribution.attribution(cmd.workspaceId);
      case 'followup-class':
        return visible(await this.ops.getWorkspaceFollowupClass(cmd.workspaceId), [
          'workspaceId',
          'dataClass',
          'version',
          'classifiedAt',
          'basisCode',
        ]);
      case 'leads':
        return (await this.ops.leads(cmd.workspaceId)).map((x) =>
          visible(x, [
            'id',
            'status',
            'queue',
            'fit_verdict',
            'total_score',
            'scored_at',
            'created_at',
            'company_name',
            'company_domain',
            'company_country',
          ]),
        );
      case 'runs':
        return (await this.ops.runs(cmd.workspaceId)).map((x) => ({
          ...visible(x, ['id', 'plan_id', 'icp_id', 'status', 'created_at', 'completed_at']),
          queryLoss: queryLoss(x.stats),
        }));
      case 'outbox':
        return this.ops.outbox(cmd.workspaceId);
      case 'traces':
        return (await this.ops.traces(cmd.workspaceId, cmd.query)).map((x) => ({
          ...visible(x, [
            'id',
            'task',
            'op',
            'provider',
            'model',
            'status',
            'latency_ms',
            'input_tokens',
            'output_tokens',
            'cost_usd',
            'created_at',
          ]),
          hasError: Boolean(x.error_message),
        }));
      case 'fetches':
        return (await this.ops.fetches(cmd.query)).map((x) => ({
          ...visible(x, [
            'id',
            'source_id',
            'source_key',
            'source_label',
            'status',
            'total',
            'added',
            'updated',
            'removed',
            'unchanged',
            'cost_cents',
            'started_at',
            'finished_at',
          ]),
          hasError: Boolean(x.error),
        }));
      case 'changes':
        return (await this.ops.changes(cmd.query)).map((x) =>
          visible(x, ['id', 'source_key', 'external_id', 'change_type', 'entity_name', 'created_at']),
        );
      case 'campaign-plan-recoveries':
        return this.recoveries(cmd.workspaceId, cmd.query);
      case 'events': {
        const results = await this.events.list(actorId, cmd.workspaceId, cmd.query);
        return { ...results, data: results.data.map((row) => ({ ...row, error: safeCode(row.error) })) };
      }
      case 'event': {
        const { data } = await this.events.detail(actorId, cmd.workspaceId, cmd.eventId);
        return {
          ...data,
          replay: visible(data.replay, ['enabled', 'eligible', 'code', 'activeOperationId', 'queuedSince']),
          error: safeCode(data.error),
          diagnostics: {
            ...data.diagnostics,
            topLevelKeys: data.diagnostics.redacted ? [] : data.diagnostics.topLevelKeys,
          },
        };
      }
      case 'history': {
        const history = await this.events.replays(actorId, cmd.workspaceId, cmd.eventId);
        return {
          auditsTruncated: history.auditsTruncated,
          truncated: history.truncated,
          audits: history.audits.map((row) => visible(row, ['id', 'action', 'actorId', 'realm', 'at'])),
          data: history.data.map((row) => ({
            ...visible(row, [
              'id',
              'eventId',
              'requestedBy',
              'repairVersion',
              'expectedGeneration',
              'fromGeneration',
              'toGeneration',
              'previousStatus',
              'previousAttempts',
              'status',
              'attempts',
              'auditId',
              'createdAt',
              'completedAt',
            ]),
            previousError: safeCode(row.previousError),
            resultCode: safeCode(row.resultCode),
          })),
        };
      }
    }
  }

  // The legacy queue intentionally shows only unassigned jobs by default.
  // An exact original job may be queried even after it has been assigned.
  private recoveries(workspaceId: string, { jobId, after }: { jobId?: string; after?: string }) {
    return this.db.withWorkspace(workspaceId, async (tx) => {
      const anchor = after
        ? await tx.campaignPlanJobRecovery.findFirst({
            where: { workspaceId, jobId: after, responsibleUserId: null },
            select: { jobId: true, disposedAt: true },
          })
        : null;
      if (after && !anchor) throw invalid();
      const rows = await tx.campaignPlanJobRecovery.findMany({
        where: {
          workspaceId,
          ...(jobId ? { jobId } : { responsibleUserId: null }),
          ...(anchor
            ? {
                OR: [
                  { disposedAt: { lt: anchor.disposedAt } },
                  { disposedAt: anchor.disposedAt, jobId: { lt: anchor.jobId } },
                ],
              }
            : {}),
        },
        orderBy: [{ disposedAt: 'desc' }, { jobId: 'desc' }],
        take: 26,
        select: {
          workspaceId: true,
          campaignId: true,
          jobId: true,
          previousState: true,
          newState: true,
          reason: true,
          actorId: true,
          lastProgressAt: true,
          detectedAt: true,
          disposedAt: true,
          responsibleUserId: true,
          inboxEventId: true,
          inboxStatus: true,
          lateSuccessAt: true,
          lateSuccessAckAt: true,
          lateFailureAt: true,
          lateFailureCode: true,
          lateFailureEventAt: true,
          lateFailureEventCode: true,
          lateFailureEventId: true,
        },
      });
      const items = rows.slice(0, 25).map((row) => ({
        ...row,
        lateFailureCode: safeCode(row.lateFailureCode),
        lateFailureEventCode: safeCode(row.lateFailureEventCode),
      }));
      return { items, next: rows.length > 25 ? (items.at(-1)?.jobId ?? null) : null };
    });
  }

  async manage(actorId: string, cmd: OperationsWrite) {
    switch (cmd.op) {
      case 'account': {
        const { status, expectedStatus, expectedUpdatedAt } = cmd.input;
        return this.ops.setUserStatus(cmd.userId, status, actorId, {
          status: expectedStatus,
          updatedAt: expectedUpdatedAt,
        });
      }
      case 'classify': {
        await this.workspace(cmd.workspaceId);
        const { class: dataClass, expectedClass, expectedVersion, reasonCode } = cmd.input;
        return this.ops.updateWorkspaceFollowupClass(
          cmd.workspaceId,
          { class: dataClass, expectedVersion, reasonCode },
          actorId,
          expectedClass,
        );
      }
      case 'replay': {
        const { confirmation: _confirmation, ...input } = cmd.input;
        const request = this.events.parseReplay(input);
        const { body } = await this.events.replay(actorId, cmd.workspaceId, cmd.eventId, request);
        if (body.error) throw new ConflictException({ error: { code: body.error.code } });
        const row = body.data;
        return {
          ...visible(row, ['id', 'eventId', 'status', 'auditId', 'fromGeneration', 'toGeneration']),
          resultCode: safeCode(row.resultCode),
        };
      }
    }
  }

  async download(actorId: string, cmd: OperationsExport) {
    switch (cmd.kind) {
      case 'sources':
        return this.ops.exportSources(actorId, cmd.query.status, true);
      case 'fetches':
        return this.ops.exportFetches(actorId, cmd.query.status, true);
      case 'entities':
        return this.ops.exportEntities(actorId, cmd.query.sourceId, cmd.query.search, true);
      case 'leads':
        await this.workspace(cmd.query.workspaceId);
        return this.ops.exportLeads(actorId, cmd.query.workspaceId, cmd.query.queue, true);
    }
  }
}
