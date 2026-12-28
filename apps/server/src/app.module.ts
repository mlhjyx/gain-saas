import { ContentEvidenceModule } from './content-evidence/content-evidence.module.js';
import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { IdempotencyInterceptor } from './shared/idempotency.interceptor.js';
import { IdempotencyService } from './shared/idempotency.service.js';
import { ConfigModule } from './shared/config.module.js';
import { HealthController } from './health/health.controller.js';
import { PrismaService } from './shared/prisma.service.js';
import { TenantModule } from './tenant/tenant.module.js';
import { OpsModule } from './ops/ops.module.js';
import { ServiceModule } from './service/service.module.js';
import { BffModule } from './bff/bff.module.js';
import { CampaignModule } from './campaign/campaign.module.js';
import { OutreachModule } from './outreach/outreach.module.js';
import { ChannelsModule } from './channels/channels.module.js';
import { ChannelsRuntimeModule } from './channels/runtime/channels-runtime.module.js';
import { R4Module } from './r4/r4.module.js';
import { CooperationModule } from './cooperation/cooperation.module.js';
import { AdminBridgeModule } from './admin-bridge/admin-bridge.module.js';

/**
 * 三域单服务(技术方案 §1/SD9):
 * - TenantModule:租户域(admin/member),承载认证/成员;
 * - BffModule:租户域 BFF 代理(SD7 路由表);
 * - OpsModule:运营域(operator),PG 白名单 + Temporal 集成面,M5 起承载;
 * - ServiceModule:服务域(JWKS 签发、事件消费)。
 * 三个登录域/三条 guard 链在这里汇聚,边界负向测试对应 PRD E1。
 */
@Module({
  imports: [ConfigModule, TenantModule, OpsModule, ServiceModule, BffModule, CampaignModule, OutreachModule, ContentEvidenceModule, ChannelsModule, ChannelsRuntimeModule, R4Module, CooperationModule, AdminBridgeModule],
  controllers: [HealthController],
  providers: [
    PrismaService,
    IdempotencyService,
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
  ],
})
export class AppModule {}
