if (require.main === module) require('./shared/load-env.js');
import { recoveryConfigured } from './shared/recovery-hold.js';
import 'reflect-metadata';
import { observeJob } from './shared/job-observation.js';
import { NestFactory } from '@nestjs/core';
import { Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import {
  PLANNER_RECOVERY_INTERVAL_MS,
  plannerTimeoutMinutes,
  recoverOverduePlannerJobs,
} from './campaign/campaign-plan-recovery.js';
import { DiscoveryDispatchWorker } from './bff/discovery-dispatch-worker.js';
import { EngineHttp } from './bff/engine-http.js';
import { IdempotencyService } from './shared/idempotency.service.js';
import { EmployeeDiscoveryReconciliation } from './tenant/employee-discovery-reconciliation.js';
import { AppModule } from './app.module.js';
import { loadConfig } from './config/configuration.js';
import { EventConsumerService } from './service/event-consumer.service.js';
import { PrismaService } from './shared/prisma.service.js';
import { expireFollowupInbox } from './followup/mail-retention.js';
import { lockFollowupProjection } from './followup/delivery-projection.js';
import { OutreachGlobalSuppressionService } from './outreach/outreach-global-suppression.service.js';
import { EngineTokenSigner } from './service/engine-token.signer.js';
import { FollowupOutcomeDispatcher, FollowupOutcomeWorkerModule } from './followup/followup-outcome.dispatcher.js';
import { CooperationModule } from './cooperation/cooperation.module.js';
import { CooperationIntentRetentionWorker } from './cooperation/cooperation-retention.worker.js';
import { ConfigModule } from './shared/config.module.js';

@Module({
  imports: [AppModule, FollowupOutcomeWorkerModule, CooperationModule, ConfigModule],
  providers: [CooperationIntentRetentionWorker],
})
export class WorkerModule implements OnModuleDestroy {
  private readonly logger = new Logger('IdempotencyExpiry');
  private expiryTimer?: NodeJS.Timeout;
  private expiryRun?: Promise<void>;
  private stopping = false;

  startIdempotencyExpiry(prisma: PrismaService, idempotency: IdempotencyService): void {
    if (this.stopping) return;
    const expire = observeJob('idempotency-expiry', async progress => {
      const workspaces = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM public.app_ops_list_workspaces() ORDER BY id
      `;
      progress.workspaces = workspaces.length;
      const now = new Date();
      let expired = 0;
      for (const { id } of workspaces) {
        if (this.stopping) break;
        try {
          expired += await idempotency.expireWorkspaceBatch(id, now);
          progress.recordSuccess();
        } catch {
          progress.discrepancies++;
          this.logger.warn(`幂等记录清理失败 workspaceId=${id}`);
        }
      }
      return { expired };
    }, true);
    const tick = () => {
      if (this.stopping) return;
      this.expiryRun ??= expire().finally(() => { this.expiryRun = undefined; });
    };
    this.expiryTimer = setInterval(tick, 60_000).unref();
    tick();
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearInterval(this.expiryTimer);
    await this.expiryRun;
  }
}

/**
 * worker 进程:事件消费(SD4)+ 通知派发。无监听端口,独立 systemd 单元
 * gain-saas-worker.service(技术方案 §3)。
 */
async function bootstrap(): Promise<void> {
  if (recoveryConfigured()) throw new Error('RECOVERY_HOLD: automatic workers must stay stopped');
  const config = loadConfig();
  const logger = new Logger('Worker');
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['log', 'warn', 'error'] });
  app.enableShutdownHooks(['SIGINT', 'SIGTERM']);
  await app.get(EngineTokenSigner).init();
  if (config.FOLLOWUP_OUTCOME_DISPATCH_ENABLED) {
    const dispatcher = app.get(FollowupOutcomeDispatcher);
    const sendOutcomes = observeJob('outcome-dispatch', () => dispatcher.drainOnce());
    setInterval(() => void sendOutcomes(), 5_000);
    void sendOutcomes();
  }
  const globalSuppression = app.get(OutreachGlobalSuppressionService);
  const syncSuppressions = observeJob('workspace-suppression', () => globalSuppression.drainOnce());
  setInterval(() => void syncSuppressions(), 30_000);
  void syncSuppressions();

  const consumer = app.get(EventConsumerService);
  const enabled = config.EVENT_CONSUMER_ENABLED;
  logger.log(
    `事件消费 worker 已启动(enabled=${enabled},间隔 ${config.EVENT_CONSUMER_INTERVAL_MS}ms)`,
  );

  const tick = observeJob('event-consumer', async (): Promise<void> => {
    const result = await consumer.consumeOnce();
    if (result.pulled > 0 || result.skipped) {
      logger.log(`consume: ${JSON.stringify(result)}`);
    }
  });

  // Local recovery and expiry run independently of engine event intake.
  const prisma = app.get(PrismaService);
  app.get(WorkerModule).startIdempotencyExpiry(prisma, app.get(IdempotencyService));

  // Continue settling already committed intents when new writes have been disabled.
  const dispatch = app.get(DiscoveryDispatchWorker);
  const checkDispatch = observeJob('discovery-dispatch', async () => {
    await dispatch.drain();
  });
  void checkDispatch();
  setInterval(() => void checkDispatch(), 1_000).unref();

  if (config.EMPLOYEE_DISCOVERY_PROTECTION_ENABLED && config.EMPLOYEE_DISCOVERY_PROTECTION_WORKSPACES.length) {
    const protection = new EmployeeDiscoveryReconciliation(
      prisma, app.get(IdempotencyService), app.get(EngineHttp), config,
    );
    const checkProtection = observeJob('discovery-protection', () => protection.drain(), true);
    void checkProtection();
    setInterval(() => void checkProtection(), 30_000).unref();
  }

  const expireInbox = observeJob('inbox-expiry', async () => {
    const workspaces = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.app_ops_list_workspaces() ORDER BY id
    `;
    const now = new Date();
    let expired = 0;
    for (const { id } of workspaces) {
      expired += await prisma.withWorkspace(id, async (tx) => {
        await lockFollowupProjection(tx, id);
        return expireFollowupInbox(tx, id, now);
      });
    }
    return { workspaces: workspaces.length, expired };
  }, true);
  setInterval(() => void expireInbox(), 15 * 60_000).unref();
  await expireInbox();
  // On startup, processing the inbox and pulling the engine outbox take precedence.
  await tick();
  if (enabled) {
    setInterval(() => void tick(), config.EVENT_CONSUMER_INTERVAL_MS);
  }

  if (config.CAMPAIGN_PLAN_RECOVERY_ENABLED) {
    const timeoutMinutes = plannerTimeoutMinutes(config.CAMPAIGN_PLAN_RECOVERY_TIMEOUT_MINUTES);
    const recoverPlanner = observeJob('planner-recovery', async () => {
      const disposed = await recoverOverduePlannerJobs(prisma, timeoutMinutes, {
        projectReadyReceipts: (workspaceId, eventIds) => consumer.retryPlannerFailureReceipts(workspaceId, eventIds),
      });
      return { disposed };
    }, true);
    await recoverPlanner();
    setInterval(() => void recoverPlanner(), PLANNER_RECOVERY_INTERVAL_MS);
  }
}

if (require.main === module) void bootstrap();
