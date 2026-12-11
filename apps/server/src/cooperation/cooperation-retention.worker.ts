import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { COOPERATION_ERASURE_BATCH_SIZE, CooperationIntentService } from './cooperation.service.js';

const DEFAULT_RETENTION_MONTHS = 12;
const DAILY_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_BATCHES_PER_RUN = 10;

@Injectable()
export class CooperationIntentRetentionWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(CooperationIntentRetentionWorker.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly intents: CooperationIntentService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onApplicationBootstrap(): void {
    // 紧急停用开关：只停这一个任务，不必回退整个 worker。
    const enabled = (this.config.COOPERATION_INTENT_RETENTION_ENABLED ?? 'true').trim().toLowerCase();
    if (['false', 'off', '0', 'no'].includes(enabled)) {
      this.logger.warn('合作意向到期擦除已停用（COOPERATION_INTENT_RETENTION_ENABLED）');
      return;
    }
    const retentionMonths = this.retentionMonths();
    this.timer = setInterval(() => void this.run(retentionMonths), DAILY_INTERVAL_MS).unref();
    void this.run(retentionMonths);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private retentionMonths(): number {
    const raw = this.config.COOPERATION_INTENT_RETENTION_MONTHS;
    if (raw === undefined) return DEFAULT_RETENTION_MONTHS;
    const months = Number(raw);
    if (/^\d+$/.test(raw.trim()) && months >= 1 && months <= DEFAULT_RETENTION_MONTHS) return months;
    this.logger.warn('COOPERATION_INTENT_RETENTION_MONTHS 需为 1–12 的整数，已使用默认值 12');
    return DEFAULT_RETENTION_MONTHS;
  }

  private async run(retentionMonths: number): Promise<void> {
    if (this.running) return;
    this.running = true;
    let erased = 0;
    try {
      let capped = false;
      for (let batch = 0; batch < MAX_BATCHES_PER_RUN; batch += 1) {
        const count = await this.intents.eraseExpiredBatch(retentionMonths);
        erased += count;
        if (count < COOPERATION_ERASURE_BATCH_SIZE) break;
        if (batch === MAX_BATCHES_PER_RUN - 1) capped = true;
      }
      this.logger.log(capped
        ? `合作意向到期擦除条数 ${erased}（已达单轮上限，余量下一轮继续）`
        : `合作意向到期擦除条数 ${erased}`);
    } catch {
      this.logger.warn(`合作意向到期擦除未完成，已擦除 ${erased} 条，下一轮重试`);
    } finally {
      this.running = false;
    }
  }
}
