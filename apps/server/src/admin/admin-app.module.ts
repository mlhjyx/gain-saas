import { AdminOperationsService } from './operations.service.js';
import { AdminOperationsController } from './operations.controller.js';
import { AdminGovernanceController } from './governance.controller.js';
import { AdminGovernanceService } from './governance.service.js';
import { AdminResourcesController } from './resources.controller.js';
import { AdminResourcesService } from './resources.service.js';
import { ApplicationsController } from './applications.controller.js';
import { ApplicationsService } from './applications.service.js';
import { AdminAcquisitionService } from './acquisition.service.js';
import { AdminSupportController } from './support.controller.js';
import { AdminSupportService } from './support.service.js';
import { AdminEvidenceController } from './evidence.controller.js';
import { AdminEvidenceService } from './evidence.service.js';
import { Module, type DynamicModule } from '@nestjs/common';
import { AdminGuard } from './access.guard.js';
import { AdminSearchController } from './search.controller.js';
import { AdminSearchService } from './search.service.js';
import { AdminAccessService } from './access.service.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';
import { AdminDatabase } from './admin-database.js';
import { AdminHealthController, DisabledAdminController } from './admin-health.controller.js';
import { AdminAuthController } from './auth.controller.js';
import { AdminBridgeClient } from './admin-bridge.client.js';
import { AdminCooperationController } from './cooperation.controller.js';
import { AdminCooperationService } from './cooperation.service.js';
import { AdminDeskController } from './desk.controller.js';
import { AdminDocumentLimitsService } from './document-limits.service.js';
import { AdminEvaluationController } from './evaluation.controller.js';
import { AdminEvaluationService } from './evaluation.service.js';
import { AdminProviderHealthController } from './provider-health.controller.js';
import { AdminProviderHealthService } from './provider-health.service.js';
import { AdminSessionService } from './session.service.js';
import { AdminWorkspaceOpsController } from './workspace-ops.controller.js';
import { AdminWorkspaceOpsService } from './workspace-ops.service.js';

@Module({ controllers: [AdminHealthController] })
export class AdminAppModule {
  static register(config: AdminConfig | null): DynamicModule {
    if (!config) return { module: AdminAppModule, controllers: [DisabledAdminController] };
    return {
      module: AdminAppModule,
      controllers: [AdminOperationsController, AdminGovernanceController, AdminResourcesController, ApplicationsController, AdminAuthController, AdminCooperationController, AdminDeskController, AdminEvaluationController, AdminEvidenceController, AdminProviderHealthController, AdminSupportController, AdminSearchController, AdminWorkspaceOpsController],
      providers: [
        { provide: ADMIN_CONFIG, useValue: config },
        AdminOperationsService, AdminGovernanceService, AdminResourcesService, ApplicationsService, AdminDatabase, AdminSessionService, AdminAccessService, AdminGuard, AdminDocumentLimitsService, AdminEvidenceService,
        AdminAcquisitionService, AdminSupportService, AdminSearchService, AdminBridgeClient, AdminCooperationService, AdminEvaluationService, AdminProviderHealthService, AdminWorkspaceOpsService,
      ],
    };
  }
}
