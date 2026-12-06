import './shared/load-env.js';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger, Module } from '@nestjs/common';
import {
  PLANNER_RECOVERY_INTERVAL_MS,
  plannerTimeoutMinutes,
  recoverOverduePlannerJobs,
} from './campaign/campaign-plan-recovery.js';
import { DiscoveryDispatchWorker } from './bff/discovery-dispatch-worker.js';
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
class WorkerModule {}

/**
 * worker 进程:事件消费(SD4)+ 通知派发。无监听端口,独立 systemd 单元
 * gain-saas-worker.service(技术方案 §3)。
 */
async function bootstrap(): Promise<void> {
  const config = loadConfig();
  const logger = new Logger('Worker');
  const app = await NestFactory.createApplicationContext(WorkerModule, { logger: ['log', 'warn', 'error'] });
  await app.get(EngineTokenSigner).init();
  if (config.FOLLOWUP_OUTCOME_DISPATCH_ENABLED) {
    const dispatcher = app.get(FollowupOutcomeDispatcher);
    setInterval(() => void dispatcher.drainOnce(), 5_000);
    void dispatcher.drainOnce();
  }
  const globalSuppression = app.get(OutreachGlobalSuppressionService);
  setInterval(() => void globalSuppression.drainOnce(), 30_000);
  void globalSuppression.drainOnce();

  const consumer = app.get(EventConsumerService);
  const enabled = config.EVENT_CONSUMER_ENABLED;
  logger.log(
    `事件消费 worker 已启动(enabled=${enabled},间隔 ${config.EVENT_CONSUMER_INTERVAL_MS}ms)`,
  );

  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return; // 积压回放时一页可超过 tick 间隔,重入会重复拉页并回退游标
    running = true;
    try {
      const result = await consumer.consumeOnce();
      if (result.pulled > 0 || result.skipped) {
        logger.log(`consume: ${JSON.stringify(result)}`);
      }
    } catch (err) {
      logger.error(`consume 失败(下一轮重试): ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
    }
  };

  // Local recovery and expiry run independently of engine event intake.
  const prisma = app.get(PrismaService);

  // Continue settling already committed intents when new writes have been disabled.
  const dispatch = app.get(DiscoveryDispatchWorker);
  let checking = false;
  const checkDispatch = async () => {
    if (checking) return;
    checking = true;
    try { await dispatch.drain(); } catch { logger.warn('寻源核对本轮未完成'); }
    finally { checking = false; }
  };
  void checkDispatch();
  setInterval(() => void checkDispatch(), 1_000).unref();

  let expiring = false;
  const expireInbox = async () => {
    if (expiring) return;
    expiring = true;
    try {
      const workspaces = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM public.app_ops_list_workspaces() ORDER BY id
      `;
      const now = new Date();
      for (const { id } of workspaces) await prisma.withWorkspace(id, async (tx) => {
        await lockFollowupProjection(tx, id);
        await expireFollowupInbox(tx, id, now);
      });
    } catch {
      logger.warn('待认领来信保留期清理失败，下一轮重试');
    } finally {
      expiring = false;
    }
  };
  setInterval(() => void expireInbox(), 15 * 60_000).unref();
  await expireInbox();
  // On startup, processing the inbox and pulling the engine outbox take precedence.
  await tick();
  if (enabled) {
    setInterval(() => void tick(), config.EVENT_CONSUMER_INTERVAL_MS);
  }

  if (config.CAMPAIGN_PLAN_RECOVERY_ENABLED) {
    const timeoutMinutes = plannerTimeoutMinutes(config.CAMPAIGN_PLAN_RECOVERY_TIMEOUT_MINUTES);
    let recovering = false;
    const recoverPlanner = async () => {
      if (recovering) return;
      recovering = true;
      try {
        await recoverOverduePlannerJobs(prisma, timeoutMinutes, {
          projectReadyReceipts: (workspaceId, eventIds) => consumer.retryPlannerFailureReceipts(workspaceId, eventIds),
        });
      } catch {
        logger.warn('规划作业巡检失败，下轮重试');
      } finally {
        recovering = false;
      }
    };
    await recoverPlanner();
    setInterval(() => void recoverPlanner(), PLANNER_RECOVERY_INTERVAL_MS);
  }
}

void bootstrap();
