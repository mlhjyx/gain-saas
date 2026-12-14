import { HttpException, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import type { SaasRole } from '../service/engine-token.signer.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { publicErrorCode, publicRequestId } from '../shared/http-error.js';

/**
 * 引擎调用(SD7):BFF 内现铸 ≤60s RS256 token(workspace claim + 角色),调 /api/v1/*。
 * 上游错误在转成 SaaS 异常时只提取错误码和关联 ID。
 */

export interface EngineCallResult {
  status: number;
  body: unknown;
  contentType: string;
  headers: Record<string, string>;
}

export type EngineStreamResult =
  | {
      status: number;
      headers: Headers;
      contentType: string;
      errorBody: unknown;
      bodyStream?: never;
    }
  | {
      status: number;
      headers: Headers;
      contentType: string;
      bodyStream: ReadableStream<Uint8Array> | null;
      errorBody?: never;
    };

@Injectable()
export class EngineHttp {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly signer: EngineTokenSigner,
  ) {}

  async call(
    tenant: Pick<TenantRequestContext, 'userId' | 'workspaceId' | 'role'> &
      Pick<import('../outreach/outreach-consent.service.js').OutreachTenant, 'senderActor'>,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    enginePath: string,
    options: { query?: Record<string, string>; body?: unknown; rawBody?: string; binaryBody?: Uint8Array; binaryContentType?: string; headers?: Record<string, string>; timeoutMs?: number; redirect?: RequestRedirect } = {},
  ): Promise<EngineCallResult> {
    const actor = tenant.senderActor;
    let token: string | null;
    if (actor) {
      if (actor.workspaceId !== tenant.workspaceId || actor.principalId !== tenant.userId ||
          actor.kind !== 'service' || actor.jobCode !== 'outreach_send') throw new Error('OUTREACH_ACTOR_MISMATCH');
      if (method === 'POST' && ['/outreach/dnc/check', '/outreach/dnc/workspace/check-channels'].includes(enginePath)) {
        token = await this.signer.mintDncReader(actor);
      } else if (method === 'POST' && enginePath === '/outreach/contact-eligibility') {
        // This endpoint only accepts the existing control-plane service header.
        token = null;
      } else if (method === 'GET' && /^\/(?:icps\/[\da-f-]{36}|leads\/[\da-f-]{36}\/package|companies\/[\da-f-]{36}\/offerings)$/iu.test(enginePath)) {
        // Same workspace evidence reader used by FollowupDraftEvidenceService.readPackage.
        token = await this.signer.mint({ subjectId: 'saas-event-consumer', workspaceId: actor.workspaceId, roles: ['saas-event-consumer'] });
      } else throw new Error('OUTREACH_WORKER_ROUTE_FORBIDDEN');
    } else {
      const role: SaasRole = tenant.role === 'admin' ? 'saas-admin' : 'saas-member';
      token = await this.signer.mint({ subjectId: tenant.userId, workspaceId: tenant.workspaceId, roles: [role] });
    }
    const url = new URL(`/api/v1${enginePath}`, this.config.ENGINE_ORIGIN);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, value);
    }
    const hasRawBody = options.rawBody !== undefined;
    const hasBinaryBody = options.binaryBody !== undefined;
    const res = await fetch(url, {
      method,
      redirect: actor ? 'error' : options.redirect,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(hasBinaryBody
          ? { 'content-type': options.binaryContentType ?? 'application/octet-stream' }
          : hasRawBody
            ? { 'content-type': 'text/csv; charset=utf-8' }
            : options.body !== undefined
              ? { 'content-type': 'application/json' }
              : {}),
        ...(options.headers ?? {}),
      },
      body: hasBinaryBody
        ? (options.binaryBody as unknown as BodyInit)
        : hasRawBody
          ? options.rawBody
          : options.body !== undefined
            ? JSON.stringify(options.body)
            : undefined,
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    });
    const contentType = res.headers.get('content-type') ?? 'application/json';
    const headers = Object.fromEntries(res.headers.entries());
    if (contentType.includes('application/json')) {
      return { status: res.status, body: await res.json().catch(() => ({})), contentType, headers };
    }
    // 非 JSON(周报 CSV)按原始字节透传:res.text() 按 fetch 规范吞掉 UTF-8 BOM,
    // 浏览器下载的 CSV 在 Excel 里会中文乱码。Buffer 原样交给 res.send。
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()), contentType, headers };
  }

  async executionAdmission(workspaceId: string, planId: string, attemptId: string, digest: string) {
    const token = await this.signer.mintDiscoveryReconciler(workspaceId);
    const path = '/api/v1/query-plans/' + encodeURIComponent(planId.toLowerCase())
      + '/execution-attempts/' + encodeURIComponent(attemptId.toLowerCase());
    const res = await fetch(new URL(path, this.config.ENGINE_ORIGIN), {
      headers: { authorization: 'Bearer ' + token, 'X-Execution-Request-SHA256': digest },
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  }

  async openStream(
    tenant: Pick<TenantRequestContext, 'userId' | 'workspaceId' | 'role'>,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    enginePath: string,
    options: {
      query?: Record<string, string>;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<EngineStreamResult> {
    const role: SaasRole = tenant.role === 'admin' ? 'saas-admin' : 'saas-member';
    const token = await this.signer.mint({
      subjectId: tenant.userId,
      workspaceId: tenant.workspaceId,
      roles: [role],
    });
    const url = new URL(`/api/v1${enginePath}`, this.config.ENGINE_ORIGIN);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, value);
    }
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 30_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(options.headers ?? {}),
      },
      signal,
    });
    const contentType = res.headers.get('content-type') ?? 'application/octet-stream';
    if (res.status >= 400) {
      let errorBody: unknown = {};
      if (contentType.includes('application/json')) {
        errorBody = await res.json().catch(() => ({}));
      } else {
        await res.body?.cancel().catch(() => undefined);
      }
      return { status: res.status, headers: res.headers, contentType, errorBody };
    }
    return { status: res.status, headers: res.headers, contentType, bodyStream: res.body };
  }

  /** 非引擎 JWT 的服务身份调用(事件消费等),不走租户角色。 */
  async callWithToken(
    token: string,
    method: 'GET' | 'POST',
    path: string,
    options: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<Response> {
    const url = new URL(`/api/v1${path}`, this.config.ENGINE_ORIGIN);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(key, value);
    }
    return fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  }

  /** 引擎 401 是服务凭据被拒，保留 502，避免前端将其当成会话过期。 */
  clientException(status: number, engineBody: unknown, headers?: Headers | Record<string, string>): HttpException {
    const body = engineBody as {
      error?: { code?: unknown };
      requestId?: unknown;
      traceId?: unknown;
      meta?: { requestId?: unknown; traceId?: unknown };
    } | null;
    const engineCode = publicErrorCode(body?.error?.code);
    const code = status === 401
      ? 'UPSTREAM_AUTH_REJECTED'
      : engineCode ?? (status === 403 ? 'SCOPE_REQUIRED' : 'UNKNOWN');
    const getHeader = (name: string) => headers instanceof Headers ? headers.get(name) : headers?.[name];
    const requestId = publicRequestId(getHeader('x-request-id'))
      ?? publicRequestId(body?.meta?.requestId) ?? publicRequestId(body?.requestId);
    const traceId = publicRequestId(getHeader('x-trace-id'))
      ?? publicRequestId(body?.meta?.traceId) ?? publicRequestId(body?.traceId);
    return new HttpException({
      error: { code },
      meta: { engineCode, requestId, traceId, upstreamStatus: status },
    }, status === 401 ? 502 : status);
  }
}
