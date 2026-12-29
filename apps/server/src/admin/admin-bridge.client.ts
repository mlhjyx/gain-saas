import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  ADMIN_BRIDGE_HEADER,
  assertLoopbackBridgeOrigin,
  canonicalBridgePath,
  signBridgeToken,
  stableJson,
  type AdminBridgeActionName,
} from '../shared/admin-bridge-protocol.js';
import { ADMIN_CONFIG, type AdminConfig } from './admin-config.js';

const BRIDGE_TIMEOUT_MS = 15_000;
const BRIDGE_MIN_TIMEOUT_MS = 1_000;
const BRIDGE_MAX_TIMEOUT_MS = 45_000;

@Injectable()
export class AdminBridgeClient {
  constructor(@Inject(ADMIN_CONFIG) private readonly config: AdminConfig) {}

  get enabled(): boolean {
    return Boolean(this.config.internalBridge);
  }

  async request<T>(params: {
    actorId: string;
    action: AdminBridgeActionName;
    method: 'GET' | 'POST' | 'PATCH';
    path: string;
    body?: Record<string, unknown>;
    timeoutMs?: number;
  }): Promise<T> {
    const bridge = this.config.internalBridge;
    if (!bridge) {
      throw new ServiceUnavailableException({ code: 'ADMIN_BRIDGE_NOT_CONFIGURED' });
    }
    const origin = assertLoopbackBridgeOrigin(bridge.origin);
    const canonicalPath = canonicalBridgePath(params.path);
    if (!canonicalPath.startsWith('/api/internal/admin-bridge/')) {
      throw new ForbiddenException({ code: 'ADMIN_BRIDGE_PATH_DENIED' });
    }
    const timeoutMs = params.timeoutMs !== undefined
      ? Math.min(Math.max(Math.trunc(params.timeoutMs), BRIDGE_MIN_TIMEOUT_MS), BRIDGE_MAX_TIMEOUT_MS)
      : BRIDGE_TIMEOUT_MS;
    const { token, jti } = await signBridgeToken({
      secret: bridge.secret,
      actorId: params.actorId,
      action: params.action,
      method: params.method,
      path: canonicalPath,
      body: params.body,
    });
    // The bridge records this identifier before a platform write. It remains
    // useful when the response is interrupted or cannot be decoded.
    const governance = params.action === 'governance.manage';
    const recorded = params.action === 'resources.manage' || params.action === 'resources.channel.review' ||
      (governance && params.body?.op === 'agent.status');
    const correlation = recorded ? {requestId:jti} : {};
    const timeoutReference = governance ? correlation : {requestId:jti};
    const url = new URL(canonicalPath, origin);
    let response: Response;
    try {
      response = await fetch(url, {
        method: params.method,
        headers: {
          [ADMIN_BRIDGE_HEADER]: token,
          ...(params.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: params.body !== undefined ? stableJson(params.body) : undefined,
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new GatewayTimeoutException({ code: 'ADMIN_BRIDGE_TIMEOUT', ...timeoutReference });
      }
      throw new ServiceUnavailableException({ code: 'ADMIN_BRIDGE_UNAVAILABLE', ...correlation });
    }
    if (response.ok) {
      let parsed: unknown;
      try {
        parsed = await response.json();
      } catch (error) {
        if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
          throw new GatewayTimeoutException({ code: 'ADMIN_BRIDGE_TIMEOUT', ...timeoutReference });
        }
        throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE', ...correlation });
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE', ...correlation });
      }
      return parsed as T;
    }
    let payload: Record<string, unknown> | null = null;
    try {
      const parsedError = await response.json();
      if (parsedError && typeof parsedError === 'object' && !Array.isArray(parsedError)) {
        payload = parsedError as Record<string, unknown>;
      }
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new GatewayTimeoutException({ code: 'ADMIN_BRIDGE_TIMEOUT', ...timeoutReference });
      }
    }
    const nested = payload?.error && typeof payload.error === 'object'
      ? (payload.error as Record<string, unknown>)
      : null;
    const meta = payload?.meta && typeof payload.meta === 'object'
      ? (payload.meta as Record<string, unknown>)
      : null;
    const code = typeof nested?.code === 'string'
      ? nested.code
      : typeof payload?.code === 'string'
        ? payload.code
        : undefined;
    const message = typeof nested?.message === 'string' ? nested.message : undefined;
    const details = Array.isArray(nested?.details) ? nested.details : undefined;
    const requestId = typeof meta?.requestId === 'string'
      ? meta.requestId
      : typeof nested?.requestId === 'string'
        ? nested.requestId
        : typeof payload?.requestId === 'string'
          ? payload.requestId
          : correlation.requestId;
    const errorPayload = code
      ? {
          code,
          ...(message ? { message } : {}),
          ...(details ? { details } : {}),
          ...(requestId ? { requestId } : {}),
        }
      : { code: 'ADMIN_BRIDGE_UPSTREAM_ERROR', ...(requestId ? { requestId } : {}) };
    if (response.status === 400) throw new BadRequestException(errorPayload);
    if (response.status === 403) throw new ForbiddenException(errorPayload);
    if (response.status === 404) throw new NotFoundException(errorPayload);
    if (response.status === 409) throw new ConflictException(errorPayload);
    if (response.status === 422) throw new UnprocessableEntityException(errorPayload);
    if (response.status === 429) throw new HttpException(errorPayload, HttpStatus.TOO_MANY_REQUESTS);
    if (response.status === 502) throw new BadGatewayException(errorPayload);
    if (response.status === 503) throw new ServiceUnavailableException(errorPayload);
    if (response.status === 504) throw new GatewayTimeoutException(errorPayload);
    throw new InternalServerErrorException(
      code === 'COOPERATION_ERASURE_UNAVAILABLE'
        ? { code, ...(requestId ? { requestId } : {}) }
        : { code: 'ADMIN_BRIDGE_UPSTREAM_ERROR', ...(requestId ? { requestId } : {}) },
    );
  }
}
