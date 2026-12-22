import { Module, type DynamicModule } from '@nestjs/common';
import { AdminGuard } from './access.guard.js';
import { AdminAccessService } from './access.service.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';
import { AdminDatabase } from './admin-database.js';
import { AdminHealthController, DisabledAdminController } from './admin-health.controller.js';
import { AdminAuthController } from './auth.controller.js';
import { AdminDeskController } from './desk.controller.js';
import { AdminDocumentLimitsService } from './document-limits.service.js';
import { AdminSessionService } from './session.service.js';

@Module({ controllers: [AdminHealthController] })
export class AdminAppModule {
  static register(config: AdminConfig | null): DynamicModule {
    if (!config) return { module: AdminAppModule, controllers: [DisabledAdminController] };
    return {
      module: AdminAppModule,
      controllers: [AdminAuthController, AdminDeskController],
      providers: [
        { provide: ADMIN_CONFIG, useValue: config },
        AdminDatabase, AdminSessionService, AdminAccessService, AdminGuard, AdminDocumentLimitsService,
      ],
    };
  }
}
