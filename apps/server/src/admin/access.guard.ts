import { Injectable, UnauthorizedException, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminDatabase } from './admin-database.js';
import { AdminSessionService } from './session.service.js';

export interface AdminRequest extends Request {
  admin: AdminActor;
  adminSession: Awaited<ReturnType<AdminAccessService['session']>>;
}

@Injectable()
export class AdminGuard implements CanActivate {
  constructor(
    private readonly db: AdminDatabase,
    private readonly sessions: AdminSessionService,
    private readonly access: AdminAccessService,
  ) {}

  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<AdminRequest>();
    const actor = await this.sessions.claims(req.cookies?.[this.sessions.cookieName]);
    if (!actor) throw new UnauthorizedException({ code: 'ADMIN_AUTH_REQUIRED' });
    req.adminSession = await this.db.$transaction(tx => this.access.session(tx, actor));
    req.admin = actor;
    return true;
  }
}
