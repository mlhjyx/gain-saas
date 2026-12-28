import { HttpAdapterHost } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import { ContactAvatarsController } from './contact-avatars.controller.js';
import { ContactAvatarsService } from './contact-avatars.service.js';
import { EmployeeTasksController } from './employee-tasks.controller.js';
import { EmployeeOrganizationController } from './employee-organization.controller.js';
import { EmployeeResourceAuthorityController } from './employee-resource-authority.controller.js';
import { EmployeeResourcesController } from './employee-resources.controller.js';
import { EmployeeResourcesService } from './employee-resources.service.js';
import { EmployeeResourceApprovalController } from './employee-resource-approval.controller.js';
import { EmployeeResourceApprovalService } from './employee-resource-approval.service.js';
import { EmployeeSharingController } from './employee-sharing.controller.js';
import { EmployeeSharingService } from './employee-sharing.service.js';
import { EmployeeFollowupsController } from './employee-followups.controller.js';
import { EmployeeOrganizationService } from './employee-organization.service.js';
import { EmployeeTasksService } from './employee-tasks.service.js';
import { EmployeeCustomersController } from './employee-customers.controller.js';
import { EmployeeCustomersService } from './employee-customers.service.js';
import { EmployeeProjectsController } from './employee-projects.controller.js';
import { EmployeeCustomerAuthorityController } from './employee-customer-authority.controller.js';
import { PurchaseHandoverController } from '../handover/purchase-handover.controller.js';
import { IdentityMailService } from './identity-mail.service.js';
import { IdempotencyService } from '../shared/idempotency.service.js';
import { EmployeeNotification, EmployeesController } from './employees.controller.js';
import { EmployeeActivationService, EmployeeActivationDelivery, OwnerActivationService, OwnerActivationDelivery } from './owner-activation.service.js';
import { forwardRef, Module } from '@nestjs/common';
import { ConfigModule } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { AuditController } from './audit.controller.js';
import { RegistrationDelivery, RegistrationService } from './registration.service.js';
import { MembersController } from './members.controller.js';
import { DiscoveryRunsController } from './discovery-runs.controller.js';
import { NotificationsController } from './notifications.controller.js';
import { RealtimeEventsController } from './realtime-events.controller.js';
import { RealtimeEventsModule } from './realtime-events.module.js';
import { ClaimDraftsController } from './claim-drafts.controller.js';
import { RunTraceController } from './run-trace.controller.js';
import { PurchaseService } from '../purchases/purchase.service.js';
import { PurchaseController } from '../purchases/purchase.controller.js';
import { PurchaseFormController } from '../purchases/purchase-form.controller.js';
import { PurchaseQuoteService } from '../purchases/purchase-quote.service.js';
import { PurchaseQuoteController } from '../purchases/purchase-quote.controller.js';
import { PurchaseReminderService } from '../purchases/purchase-reminder.service.js';
import { PurchaseReminderController } from '../purchases/purchase-reminder.controller.js';
import { PiiCryptoModule } from '../shared/pii-crypto.module.js';
import { QgoController } from '../qgo/qgo.controller.js';
import { SaoController } from '../qgo/sao.controller.js';
import { QgoService } from '../qgo/qgo.service.js';
import { WorkspacesController } from './workspaces.controller.js';
import { WorkspaceContextController } from './workspace-context.controller.js';
import { AdminGuard } from './admin.guard.js';
import { TenantGuard } from './tenant.guard.js';
import { SessionService } from './session.service.js';
import { AuthThrottleService } from '../shared/auth-throttle.service.js';
import { ChannelsPersistenceModule } from '../channels/persistence/channels-persistence.module.js';
import { EngineHttp } from '../bff/engine-http.js';
import { ServiceModule } from '../service/service.module.js';

/**
 * 租户域:认证、成员、BFF(代理与业务控制器挂同一守卫链)。
 * TenantGuard → (AdminGuard) 是租户域唯一入口链;引擎 JWT 只在服务端铸造(SD7)。
 * EngineHttp 在此自持一份实例(无状态):ClaimDraftsController 需要代理引擎,
 * 而 BffModule 依赖本模块,不能反向导入。
 */
@Module({
  imports: [ConfigModule, PiiCryptoModule, RealtimeEventsModule, ChannelsPersistenceModule, forwardRef(() => ServiceModule)],
  controllers: [EmployeeResourcesController, EmployeeResourceAuthorityController, EmployeeResourceApprovalController, EmployeeSharingController, EmployeeFollowupsController, EmployeeOrganizationController, EmployeeTasksController, EmployeeCustomersController, EmployeeCustomerAuthorityController, EmployeeProjectsController, PurchaseHandoverController, EmployeesController, AuthController, MembersController, AuditController, DiscoveryRunsController, NotificationsController, RealtimeEventsController, ClaimDraftsController, RunTraceController, QgoController, SaoController, PurchaseController, PurchaseFormController, PurchaseQuoteController, PurchaseReminderController, WorkspacesController, WorkspaceContextController, ContactAvatarsController],
  providers: [EmployeeResourcesService, EmployeeResourceApprovalService, EmployeeSharingService, EmployeeOrganizationService, EmployeeTasksService, EmployeeCustomersService, EmployeeActivationService, EmployeeActivationDelivery, IdempotencyService, IdentityMailService, EmployeeNotification, OwnerActivationDelivery, OwnerActivationService, RegistrationDelivery, RegistrationService, AuthService, SessionService, TenantGuard, AdminGuard, PrismaService, AuditService, AuthThrottleService, EngineHttp, QgoService, PurchaseService, PurchaseQuoteService, PurchaseReminderService, ContactAvatarsService],
  exports: [TenantGuard, AdminGuard, SessionService, PrismaService, AuditService, EngineHttp, RealtimeEventsModule, PurchaseService, PurchaseQuoteService, PurchaseReminderService, ContactAvatarsService],
})
export class TenantModule {
  constructor(host: HttpAdapterHost) {
    // Register before the global body parser. Invalid bodies, unregistered
    // methods and unmatched descendants never reach a controller or guard.
    const noStore = ['tasks', 'organization', 'sharing', 'followups', 'projects', 'resource-approvals', 'resources'].map(name => '/api/employees/' + name);
    host.httpAdapter?.use(noStore, (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('Cache-Control', 'private, no-store');
      next();
    });
  }
}
