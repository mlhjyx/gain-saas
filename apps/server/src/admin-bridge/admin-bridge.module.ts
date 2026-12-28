import { Module } from '@nestjs/common';
import { CooperationModule } from '../cooperation/cooperation.module.js';
import { OpsModule } from '../ops/ops.module.js';
import { ConfigModule } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AdminBridgeCooperationController } from './admin-bridge-cooperation.controller.js';
import { AdminBridgeGuard } from './admin-bridge.guard.js';
import { AdminBridgeProviderHealthController } from './admin-bridge-provider-health.controller.js';
import { AdminBridgeProviderHealthService } from './admin-bridge-provider-health.service.js';

@Module({
  imports: [ConfigModule, CooperationModule, OpsModule],
  controllers: [AdminBridgeCooperationController, AdminBridgeProviderHealthController],
  providers: [AdminBridgeGuard, PrismaService, AdminBridgeProviderHealthService],
})
export class AdminBridgeModule {}
