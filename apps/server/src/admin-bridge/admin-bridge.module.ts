import { QualityReportService } from './quality-report.service.js';
import { AuditService } from '../shared/audit.service.js';
import { OutreachMetricsService } from '../outreach/outreach-metrics.service.js';
import { AdminBridgeOperationsService } from './admin-bridge-operations.service.js';
import { AdminBridgeOperationsController } from './admin-bridge-operations.controller.js';
import { AdminBridgeGovernanceController } from './admin-bridge-governance.controller.js';
import { AdminBridgeGovernanceService } from './admin-bridge-governance.service.js';
import { AdminBridgeResourcesController } from './admin-bridge-resources.controller.js';
import { AdminBridgeResourcesService } from './admin-bridge-resources.service.js';
import { Module } from '@nestjs/common';
import { CooperationModule } from '../cooperation/cooperation.module.js';
import { OpsModule } from '../ops/ops.module.js';
import { ConfigModule } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AdminBridgeCooperationController } from './admin-bridge-cooperation.controller.js';
import { AdminBridgeEvaluationController } from './admin-bridge-evaluation.controller.js';
import { AdminBridgeEvaluationService } from './admin-bridge-evaluation.service.js';
import { AdminBridgeGuard } from './admin-bridge.guard.js';
import { AdminBridgeProviderHealthController } from './admin-bridge-provider-health.controller.js';
import { AdminBridgeProviderHealthService } from './admin-bridge-provider-health.service.js';
import { AdminBridgeWorkspaceController } from './admin-bridge-workspace.controller.js';
import { AdminBridgeWorkspaceService } from './admin-bridge-workspace.service.js';

@Module({
  imports: [ConfigModule, CooperationModule, OpsModule],
  controllers: [
    AdminBridgeOperationsController, AdminBridgeGovernanceController,
    AdminBridgeResourcesController,
    AdminBridgeCooperationController,
    AdminBridgeEvaluationController,
    AdminBridgeProviderHealthController,
    AdminBridgeWorkspaceController,
  ],
  providers: [
    AuditService, OutreachMetricsService, QualityReportService,
    AdminBridgeOperationsService, AdminBridgeGovernanceService,
    AdminBridgeResourcesService,
    AdminBridgeGuard,
    PrismaService,
    AdminBridgeEvaluationService,
    AdminBridgeProviderHealthService,
    AdminBridgeWorkspaceService,
  ],
})
export class AdminBridgeModule {}
