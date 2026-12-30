import { Injectable, NotFoundException } from '@nestjs/common';
import { OpsDatabase } from '../ops/ops-database.service.js';
import { OutreachMetricsService } from '../outreach/outreach-metrics.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OperationsRead } from '../shared/admin-operations.js';
import { qualityEngine } from './quality-engine.js';
import { qualityOutcomes } from './quality-outcomes.js';

@Injectable()
export class QualityReportService {
  constructor(private readonly db: PrismaService, private readonly engine: OpsDatabase,
    private readonly outreach: OutreachMetricsService) {}

  async read({ workspaceId, query }: Extract<OperationsRead, { op: 'quality' }>) {
    const { run } = query;
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (run) {
      const match = await this.db.withWorkspace(workspaceId, tx => tx.taskRun.findFirst({
        where: { workspaceId, id: run.taskRunId, taskId: run.taskId, engineRunId: run.engineRunId,
          planId: run.planId, dispatchState: { in: ['CONFIRMED','LATE_ACCEPTED'] },
          OR: [{dispatchError:null},{dispatchError: { not: 'BINDING_CONFLICT' }}] }, select: { id: true },
      }));
      if (!match) throw new NotFoundException();
    }
    const [usage, mail] = await Promise.allSettled([
      qualityEngine(this.engine, workspaceId, from, to, run ?? null),
      run ? null : this.outreach.computeWindow({ workspaceId }, from, to),
    ]);
    const engine = usage.status === 'fulfilled' ? usage.value : null;
    // A task query must not mix in unrelated workspace data.
    if (engine && run) engine.models = { rows: [], truncated: false };
    const email = mail.status === 'fulfilled' && mail.value ? {
      definition: mail.value.definitionVersion, eligibleSent: mail.value.eligibleSent,
      replies: mail.value.replies, hardBounce: mail.value.rates.hardBounceRate,
    } : null;
    const outcomes = run && engine?.run.status === 'bound'
      ? await qualityOutcomes(this.db, workspaceId, run).catch(() => null) : null;
    return { workspaceId, from, to, run: run ?? null, engine, email, outcomes };
  }
}
