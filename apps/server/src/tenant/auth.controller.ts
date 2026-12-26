import { EmployeeActivationService, OwnerActivationService } from './owner-activation.service.js';
import { RegistrationService, retiredAdmission } from './registration.service.js';
import { Body, Controller, Get, Header, HttpCode, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import {
  managedMembershipIds, organizationActor, organizationDeadline, OrganizationError,
} from './employee-organization-access.js';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service.js';
import { SESSION_COOKIE, SessionService } from './session.service.js';
import { AuthThrottleService, THROTTLE_POLICIES } from '../shared/auth-throttle.service.js';
import { TenantGuard, type TenantRequestContext } from './tenant.guard.js';
import { PrismaService } from '../shared/prisma.service.js';

declare module 'express' {
  interface Request {
    tenant?: TenantRequestContext;
  }
}

@Controller('api/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly registration: RegistrationService,
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
    private readonly throttle: AuthThrottleService,
    private readonly activation: OwnerActivationService,
    private readonly staffActivation: EmployeeActivationService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  private setSession(res: Response, session: { token: string; claims: { exp: number } }): void {
    res.cookie(SESSION_COOKIE, session.token, this.sessions.cookieOptions(this.sessions.ttl));
  }

  @Get('registration-policy')
  registrationPolicy() {
    return { data: this.registration.policy() };
  }

  @Post('register')
  @HttpCode(202)
  async register(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.registration.submit(body, req.ip ?? 'unknown') };
  }

  @Post('registration/code')
  @HttpCode(202)
  async requestCode(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.registration.requestCode(body, req.ip ?? 'unknown') };
  }

  @Post('registration/progress')
  @HttpCode(200)
  async progress(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.registration.verify(body, req.ip ?? 'unknown', 'progress') };
  }

  @Post('registration/supplement')
  @HttpCode(200)
  async supplement(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.registration.verify(body, req.ip ?? 'unknown', 'supplement') };
  }

  @Get('owner-activation/policy')
  @Header('Cache-Control', 'no-store')
  activationPolicy() {
    return { data: this.activation.policy() };
  }

  @Post('owner-activation/code')
  @HttpCode(202)
  async ownerCode(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.activation.requestCode(body, req.ip ?? 'unknown') };
  }

  @Post('owner-activation/verify')
  @HttpCode(200)
  async verifyOwner(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.activation.verify(body, req.ip ?? 'unknown') };
  }

  @Post('owner-activation/complete')
  @HttpCode(200)
  async activateOwner(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.activation.complete(body, req.ip ?? 'unknown') };
  }

  @Get('employee-activation/policy')
  @Header('Cache-Control', 'no-store')
  employeeActivationPolicy() {
    return { data: this.staffActivation.policy() };
  }

  @Post('employee-activation/code')
  @HttpCode(202)
  async employeeCode(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.staffActivation.requestCode(body, req.ip ?? 'unknown') };
  }

  @Post('employee-activation/verify')
  @HttpCode(200)
  async verifyEmployee(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.staffActivation.verify(body, req.ip ?? 'unknown') };
  }

  @Post('employee-activation/complete')
  @HttpCode(200)
  async activateEmployee(@Body() body: unknown, @Req() req: Request) {
    return { data: await this.staffActivation.complete(body, req.ip ?? 'unknown') };
  }

  @Post('login')
  @HttpCode(200)
  async login(
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    // 与登录查库口径一致（只 trim + 小写），不折叠 + 子地址：否则可借变体账号的成功登录清零目标账号的失败计数。
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const throttleKey = this.throttle.keyFor('tenant-login', [req.ip ?? 'unknown', email]);
    await this.throttle.check(throttleKey, THROTTLE_POLICIES.tenantLogin);
    try {
      const result = await this.auth.login(body);
      await this.throttle.success(throttleKey);
      this.setSession(res, result.session);
      return {
        data: {
          user: { id: result.user.id, email: result.user.email },
          workspace: { id: result.membership.workspaceId, role: result.membership.role },
        },
      };
    } catch (error) {
      const status = (error as { getStatus?: () => number })?.getStatus?.();
      if (status === 401) await this.throttle.hit(throttleKey, THROTTLE_POLICIES.tenantLogin);
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(200)
  @UseGuards(TenantGuard)
  async logout(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const tenant = req.tenant!;
    await this.auth.logout(tenant.jti, tenant.userId, tenant.workspaceId);
    res.clearCookie(SESSION_COOKIE, this.sessions.clearCookieOptions());
    return { data: { ok: true } };
  }

  @Post('password')
  @HttpCode(200)
  @UseGuards(TenantGuard)
  async changePassword(@Req() req: Request, @Body() body: Record<string, unknown>) {
    const tenant = req.tenant!;
    await this.auth.changePassword(tenant.userId, tenant.jti, body, tenant.workspaceId);
    return { data: { ok: true } };
  }

  @Get('session')
  @Header('Cache-Control', 'no-store')
  @UseGuards(TenantGuard)
  async session(@Req() req: Request) {
    const tenant = req.tenant!;
    const [user, memberships] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: tenant.userId } }),
      this.prisma.$queryRaw<
        Array<{ workspace_id: string; workspace_name: string; workspace_status: string; role: string }>
      >`SELECT workspace_id, workspace_name, workspace_status, role FROM public.app_list_user_workspaces(${tenant.userId}::uuid)
          WHERE workspace_id = ${tenant.workspaceId}::uuid`,
    ]);
    // Match the directory's review freeze, including disputed applications
    // that have not yet changed the enterprise master record.
    const canManageEmployees = tenant.canManageEmployees === true && await this.canManage(tenant);
    return {
      data: {
        user: { id: tenant.userId, email: user?.email },
        workspace: { id: tenant.workspaceId, role: tenant.role, ...(tenant.identityOnly && {
          identityOnly: true, position:tenant.position, canManageEmployees,
        }) },
        workspaces: memberships.map((m) => ({ id: m.workspace_id, name: m.workspace_name, role: m.role })),
      },
    };
  }

  private async canManage(tenant: TenantRequestContext) {
    const { workspaceId } = tenant;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      // app_employee_authority takes row locks. Keep the same order as
      // representative changes and employee management before taking them.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('enterprise-review-approval'))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'),hashtext(${workspaceId}))`;
      const [row] = await tx.$queryRaw<Array<{ allowed: boolean; installed: boolean }>>`
        SELECT EXISTS (SELECT FROM public.app_employee_authority()) AS allowed,
          to_regclass('public.employee_organization_decision') IS NOT NULL AS installed`;
      if (!row?.allowed) return false;
      // The flag is only a navigation hint. The employee controller always
      // resolves the current authority again, including for receipt replays.
      if (!this.config?.EMPLOYEE_ORGANIZATION_WORKSPACES?.includes(workspaceId)) {
        if (!row.installed) return true;
        const [state] = await tx.$queryRaw<Array<{ enrolled: boolean }>>`
          SELECT EXISTS (SELECT FROM public.employee_organization_decision
            WHERE workspace_id=${workspaceId}::uuid) AS enrolled`;
        if (state?.enrolled === false) return true;
      }
      if (!row.installed) return false;
      try {
        const actor = await organizationActor(tx, tenant, organizationDeadline(tenant), false);
        return actor.id === actor.ownerId || (await managedMembershipIds(tx, workspaceId, actor.id)).length > 0;
      } catch (error) {
        if (error instanceof OrganizationError) return false;
        throw error;
      }
    });
  }

  @Post('switch-workspace')
  @UseGuards(TenantGuard)
  async switchWorkspace() {
    return retiredAdmission();
  }

  @Post('accept-invite')
  acceptInvite() {
    return retiredAdmission();
  }
}
