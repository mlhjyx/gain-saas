import { recoveryConfigured } from '../shared/recovery-hold.js';
import { observeJob, WorkspaceProgress } from '../shared/job-observation.js';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { FollowupServicePrincipals } from '../followup/service-principals.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OutreachReconciliationService } from './outreach-reconciliation.service.js';

/**
 * 日对账 worker（P4-14，OUTREACH_RECONCILE_ENABLED 默认 false）：每天对账「昨天」的台账，
 * 遍历有发件信箱的 workspace；结果写审计（ok/差异数）。也可由运营手动 GET 端点触发。
 */
@Injectable()
export class OutreachReconciliationWorker implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly reconciliation: OutreachReconciliationService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly principals: FollowupServicePrincipals,
  ) {}

  onModuleInit(): void {
    if (recoveryConfigured()) return;
    if (!this.config.OUTREACH_RECONCILE_ENABLED) return;
    const tick = observeJob('reconciliation', (progress) => this.runOnce(undefined, progress), true);
    this.timer = setInterval(() => {
      if (!this.running) void tick();
    }, this.config.OUTREACH_RECONCILE_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(
    now: Date = new Date(),
    progress = new WorkspaceProgress(),
  ): Promise<{ workspaces: number; failing: number }> {
    if (this.running) return { workspaces: 0, failing: 0 };
    this.running = true;
    try {
      const rows = await this.prisma.$queryRaw<Array<{ workspace_id: string }>>`
        SELECT workspace_id FROM public.app_list_active_outreach_workspaces()
      `;
      const yesterday = new Date(now.getTime() - 86_400_000);
      progress.workspaces = rows.length;
      for (const row of rows) {
        const actor = await this.principals.resolve(row.workspace_id, 'outreach_reconciliation');
        if (!actor) {
          progress.skipped++;
          continue;
        }
        const result = await this.reconciliation.reconcileForWorker(actor, yesterday);
        if (result.ok) progress.recordSuccess();
        else progress.discrepancies++;
      }
      return { workspaces: rows.length, failing: progress.discrepancies };
    } finally {
      this.running = false;
    }
  }
}
