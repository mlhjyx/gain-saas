import {
  ForbiddenException,
  Inject,
  Injectable,
  ServiceUnavailableException,
  SetMetadata,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { AppConfig } from '../config/configuration.js';
import {
  ADMIN_BRIDGE_HEADER,
  isLoopbackRemoteAddress,
  parseBridgeSecret,
  verifyBridgeToken,
  type AdminBridgeActionName,
  type VerifiedBridgeClaims,
} from '../shared/admin-bridge-protocol.js';
import { APP_CONFIG } from '../shared/config.module.js';

const ADMIN_BRIDGE_ACTION_META = Symbol('ADMIN_BRIDGE_ACTION');
export const AdminBridgeAction = (action: AdminBridgeActionName) =>
  SetMetadata(ADMIN_BRIDGE_ACTION_META, action);

export interface AdminBridgeRequest extends Request {
  adminBridge: VerifiedBridgeClaims;
}

const MAX_REPLAY_ENTRIES = 10_000;

@Injectable()
export class AdminBridgeGuard implements CanActivate {
  private readonly secret: Buffer | null;
  private readonly seenJti = new Map<string, number>();

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly reflector: Reflector,
  ) {
    this.secret = config.ADMIN_INTERNAL_BRIDGE_SECRET
      ? parseBridgeSecret(config.ADMIN_INTERNAL_BRIDGE_SECRET)
      : null;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.secret) {
      throw new ServiceUnavailableException({ code: 'ADMIN_BRIDGE_NOT_CONFIGURED' });
    }
    const expectedAction = this.reflector.get<AdminBridgeActionName | undefined>(
      ADMIN_BRIDGE_ACTION_META,
      context.getHandler(),
    );
    if (!expectedAction) {
      throw new ForbiddenException({ code: 'ADMIN_BRIDGE_ACTION_DENIED' });
    }
    const req = context.switchToHttp().getRequest<AdminBridgeRequest>();
    // Strictly inspect TCP socket remoteAddress, never spoofable forwarded headers.
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      throw new ForbiddenException({ code: 'ADMIN_BRIDGE_LOOPBACK_ONLY' });
    }
    const rawHeader = req.headers[ADMIN_BRIDGE_HEADER];
    const token = typeof rawHeader === 'string' ? rawHeader.trim() : '';
    if (!token) {
      throw new UnauthorizedException({ code: 'ADMIN_BRIDGE_AUTH_REQUIRED' });
    }
    const method = req.method.toUpperCase();
    let body: unknown = undefined;
    if (method === 'GET' || method === 'HEAD') {
      const contentLength = req.headers['content-length'];
      if (contentLength && contentLength !== '0') {
        throw new UnauthorizedException({ code: 'ADMIN_BRIDGE_AUTH_INVALID' });
      }
    } else {
      body = req.body;
    }
    const claims = await verifyBridgeToken({
      secret: this.secret,
      token,
      expectedAction,
      expectedMethod: method,
      expectedPath: req.originalUrl,
      body,
    });
    if (!claims) {
      throw new UnauthorizedException({ code: 'ADMIN_BRIDGE_AUTH_INVALID' });
    }
    const now = Date.now();
    for (const [jti, expiresAtMs] of this.seenJti) {
      if (expiresAtMs <= now) this.seenJti.delete(jti);
    }
    if (this.seenJti.has(claims.jti)) {
      throw new UnauthorizedException({ code: 'ADMIN_BRIDGE_TOKEN_REPLAYED' });
    }
    if (this.seenJti.size >= MAX_REPLAY_ENTRIES) {
      throw new ServiceUnavailableException({ code: 'ADMIN_BRIDGE_BUSY' });
    }
    this.seenJti.set(claims.jti, claims.expiresAtMs + 5_000);
    req.adminBridge = claims;
    return true;
  }
}
