import { recoveryConfigured } from '../shared/recovery-hold.js';
import { observeJob, WorkspaceProgress } from '../shared/job-observation.js';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { FollowupServicePrincipals } from '../followup/service-principals.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OutreachMetricsService } from './outreach-metrics.service.js';

/**
 * 周指标快照 worker（P4-09，OUTREACH_METRICS_SNAPSHOT_ENABLED 默认 false）。
 * 遍历有发件信箱的 workspace 落 outreach_metric_snapshot；周报与成本报表只读快照/实时口径。
 */
@Injectable()
export class OutreachMetricsWorker implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly metrics: OutreachMetricsService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly principals: FollowupServicePrincipals,
  ) {}

  onModuleInit(): void {
    if (recoveryConfigured()) return;
    if (!this.config.OUTREACH_METRICS_SNAPSHOT_ENABLED) return;
    const tick = observeJob('metrics', (progress) => this.runOnce(undefined, progress), true);
    this.timer = setInterval(() => {
      if (!this.running) void tick();
    }, this.config.OUTREACH_METRICS_SNAPSHOT_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(
    now: Date = new Date(),
    progress = new WorkspaceProgress(),
  ): Promise<{ workspaces: number; snapshots: number }> {
    if (this.running) return { workspaces: 0, snapshots: 0 };
    this.running = true;
    try {
      const rows = await this.prisma.$queryRaw<Array<{ workspace_id: string }>>`
        SELECT workspace_id FROM public.app_list_active_outreach_workspaces()
      `;
      let snapshots = 0;
      progress.workspaces = rows.length;
      for (const row of rows) {
        const actor = await this.principals.resolve(row.workspace_id, 'outreach_metrics');
        if (!actor) {
          progress.skipped++;
          continue;
        }
        const created = await this.metrics.snapshotForWorker(actor, now);
        snapshots += created.length;
        if (created.length) progress.recordSuccess();
      }
      return { workspaces: rows.length, snapshots };
    } finally {
      this.running = false;
    }
  }
}
