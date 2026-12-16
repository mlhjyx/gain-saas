import { recoveryConfigured } from '../shared/recovery-hold.js';
import { observeJob, WorkspaceProgress } from '../shared/job-observation.js';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { FollowupServicePrincipals } from '../followup/service-principals.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OutreachHealthService } from './outreach-health.service.js';

/**
 * 熔断评估 worker（P4-08，OUTREACH_HEALTH_EVAL_ENABLED 默认 false）。
 * 遍历有发件信箱的 workspace 调用 evaluateWorkspace；也可由运营手动触发
 * POST /api/outreach/health/evaluate。评估只做「开闸」，关闸必须人工两步（recover→close）。
 */
@Injectable()
export class OutreachHealthWorker implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly health: OutreachHealthService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly principals: FollowupServicePrincipals,
  ) {}

  onModuleInit(): void {
    if (recoveryConfigured()) return;
    if (!this.config.OUTREACH_HEALTH_EVAL_ENABLED) return;
    const tick = observeJob('health', (progress) => this.runOnce(undefined, progress), true);
    this.timer = setInterval(() => {
      if (!this.running) void tick();
    }, this.config.OUTREACH_HEALTH_EVAL_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async runOnce(
    now: Date = new Date(),
    progress = new WorkspaceProgress(),
  ): Promise<{ workspaces: number; opened: number }> {
    if (this.running) return { workspaces: 0, opened: 0 };
    this.running = true;
    try {
      const rows = await this.prisma.$queryRaw<Array<{ workspace_id: string }>>`
        SELECT workspace_id FROM public.app_list_active_outreach_workspaces()
      `;
      let opened = 0;
      progress.workspaces = rows.length;
      for (const row of rows) {
        const actor = await this.principals.resolve(row.workspace_id, 'outreach_health');
        if (!actor) {
          progress.skipped++;
          continue;
        }
        const result = await this.health.evaluateForWorker(actor, now);
        opened += result.opened;
        progress.recordSuccess();
      }
      return { workspaces: rows.length, opened };
    } finally {
      this.running = false;
    }
  }
}
