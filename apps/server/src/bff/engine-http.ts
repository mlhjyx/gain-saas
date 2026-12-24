import http from 'node:http';
import https from 'node:https';
import { type Readable, Transform } from 'node:stream';
import { HttpException, Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import type { ImageContactReview, SaasRole } from '../service/engine-token.signer.js';
import { DispatchLeaseExpired, EngineTokenSigner } from '../service/engine-token.signer.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { publicErrorCode, publicScopeDetails, publicRequestId } from '../shared/http-error.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { followupUuid } from '../followup/delivery-projection.js';
import { resolveMemberLeadAssignment } from '../followup/member-lead-access.js';
import { engineDigest, type FrozenRequest } from './discovery-dispatch-state.js';

/**
 * 引擎调用(SD7):BFF 内现铸 ≤60s RS256 token(workspace claim + 角色),调 /api/v1/*。
 * 上游错误转成 SaaS 异常时提取错误码、关联 ID 及白名单内的业务字段。
 */

// Raised only before the execute request has been handed to fetch. Once a
// request has left, even an expired session cannot prove non-admission.
export class DispatchSessionExpired extends Error {}

export function checkDispatchDeadline(sessionDeadline: number | undefined, leaseUntil?: Date) {
  const now = Date.now();
  if (sessionDeadline !== undefined && !(sessionDeadline > now)) throw new DispatchSessionExpired();
  // Match the allocation gate and the signer's whole-second expiry.
  if (leaseUntil !== undefined && !(Math.floor(leaseUntil.getTime() / 1000) > Math.floor(now / 1000))) {
    throw new DispatchLeaseExpired();
  }
  return now;
}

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

export class UploadStreamTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`upload stream exceeded ${maxBytes} bytes`);
    this.name = 'UploadStreamTooLargeError';
  }
}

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
    options: { sessionDeadline?: number; leaseUntil?: Date; query?: Record<string, string>; body?: unknown; rawBody?: string; binaryBody?: Uint8Array; binaryContentType?: string; headers?: Record<string, string>; timeoutMs?: number; redirect?: RequestRedirect; cache?: RequestCache } = {},
  ): Promise<EngineCallResult> {
    checkDispatchDeadline(options.sessionDeadline, options.leaseUntil);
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
    const request: RequestInit = {
      method,
      redirect: actor ? 'error' : options.redirect,
      cache: options.cache,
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
    };
    checkDispatchDeadline(options.sessionDeadline, options.leaseUntil);
    const res = await fetch(url, request);
    const contentType = res.headers.get('content-type') ?? 'application/json';
    const headers = Object.fromEntries(res.headers.entries());
    // A lost execute body must reach sendOnce's original-attempt lookup, not become an empty receipt.
    if (method === 'POST' && res.status === 202 && /^\/query-plans\/[\da-f-]{36}\/execute$/iu.test(enginePath)) {
      return { status: res.status, body: await res.json(), contentType, headers };
    }
    if (contentType.includes('application/json')) {
      return { status: res.status, body: await res.json().catch(() => ({})), contentType, headers };
    }
    // 非 JSON(周报 CSV)按原始字节透传:res.text() 按 fetch 规范吞掉 UTF-8 BOM,
    // 浏览器下载的 CSV 在 Excel 里会中文乱码。Buffer 原样交给 res.send。
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()), contentType, headers };
  }

  async reviewImageContact(tenant: Pick<TenantRequestContext, 'userId' | 'workspaceId' | 'role'>,
    leadId: string, input: ImageContactReview): Promise<EngineCallResult> {
    const path = '/leads/' + encodeURIComponent(leadId) + '/image-contacts/review';
    if (tenant.role === 'admin') {
      return this.call(tenant, 'POST', path, { body: input, redirect: 'error', timeoutMs: 10_000 });
    }
    const token = await this.signer.mintAssignedImageReview(tenant.workspaceId, tenant.userId, leadId, input);
    const response = await fetch(new URL('/api/v1' + path, this.config.ENGINE_ORIGIN), {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    return {
      status: response.status, body: await response.json().catch(() => null),
      headers: Object.fromEntries(response.headers.entries()), contentType: 'application/json',
    };
  }

  executionAdmission(workspaceId: string, planId: string, attemptId: string, digest: string) {
    return this.readExecutionAttempt('/api/v1/query-plans/' + encodeURIComponent(planId.toLowerCase())
      + '/execution-attempts/' + encodeURIComponent(attemptId.toLowerCase()), workspaceId, digest, fetch);
  }

  private async readExecutionAttempt(path: string, workspaceId: string, digest: string, transport: typeof fetch) {
    const token = await this.signer.mintDiscoveryReconciler(workspaceId);
    const res = await transport(new URL(path, this.config.ENGINE_ORIGIN), {
      method: 'GET',
      headers: { authorization: 'Bearer ' + token, 'X-Execution-Request-SHA256': digest },
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5_000),
    });
    // A failed body read is inconclusive. A decoded response still needs full binding checks.
    const body = await res.json().catch((error: unknown) => {
      if (res.status === 200) throw error;
      return null;
    });
    return { status: res.status, body, headers: res.headers };
  }

  executionOutcome(workspaceId: string, planId: string, attemptId: string, digest: string) {
    return this.outcomeReader(fetch)(workspaceId, planId, attemptId, digest);
  }

  outcomeReader(transport: typeof fetch): EngineHttp['executionAdmission'] {
    return (workspaceId, planId, attemptId, digest) => this.readExecutionAttempt(
      '/api/v1/query-plans/' + encodeURIComponent(planId.toLowerCase())
      + '/execution-attempts/' + encodeURIComponent(attemptId.toLowerCase()) + '/outcome', workspaceId, digest, transport);
  }

  previewManagedDiscovery(tenant: Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role'>, frozen: FrozenRequest) {
    return this.sendManagedDiscovery(tenant, frozen, { mode: 'read-only' });
  }

  executeManagedDiscovery(tenant: Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role'>,
    frozen: FrozenRequest, leaseUntil: Date, sessionDeadline: number) {
    return this.sendManagedDiscovery(tenant, frozen, { mode: 'dispatch', leaseUntil }, sessionDeadline);
  }

  private async sendManagedDiscovery(tenant: Pick<TenantRequestContext, 'workspaceId' | 'userId' | 'role'>,
    frozen: FrozenRequest, admission: { mode: 'read-only' } | { mode: 'dispatch'; leaseUntil: Date }, sessionDeadline?: number): Promise<EngineCallResult> {
    const { workspaceId, requestedBy, planId, planIcpId, body } = frozen;
    const { attemptId, confirmationId, taskRef } = body;
    if (tenant.workspaceId.toLowerCase() !== workspaceId.toLowerCase() || tenant.userId !== requestedBy ||
      !planIcpId || !attemptId || !confirmationId) throw new Error('DISCOVERY_TASK_BINDING_INVALID');
    const leaseUntil = admission.mode === 'dispatch' ? admission.leaseUntil : undefined;
    checkDispatchDeadline(sessionDeadline, leaseUntil);
    const token = await this.signer.mintDiscoveryExecution(requestedBy, tenant.role === 'admin' ? 'saas-admin' : 'saas-member', {
      workspaceId, planId, expectedIcpId: planIcpId, attemptId, confirmationId,
      taskId: taskRef.taskId, taskRunId: taskRef.taskRunId, requestSha256: engineDigest(workspaceId, requestedBy, planId, body),
    }, admission).catch((error: unknown) => {
      // The signer knows only the lease. Apply the same session precedence
      // when it refuses locally as when it returns a token.
      if (error instanceof DispatchLeaseExpired) checkDispatchDeadline(sessionDeadline);
      throw error;
    });
    const dispatch = admission.mode === 'dispatch';
    // Use one clock reading for the decision and the remaining transport time.
    const checkedAt = checkDispatchDeadline(sessionDeadline, leaseUntil);
    const timeout = dispatch ? Math.min(30_000, admission.leaseUntil.getTime() - checkedAt) : 5_000;
    const encodedPlanId = encodeURIComponent(planId);
    const path = dispatch ? `/api/v1/query-plans/${encodedPlanId}/execute` : `/api/v1/query-plans/${encodedPlanId}/execution-preview`;
    const url = new URL(path, this.config.ENGINE_ORIGIN);
    const request: RequestInit = {
      method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeout),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    };
    checkDispatchDeadline(sessionDeadline, leaseUntil);
    const response = await fetch(url, request);
    const result = dispatch && response.status === 202 ? await response.json() : await response.json().catch(() => null);
    return { status: response.status, body: result, contentType: response.headers.get('content-type') ?? 'application/json',
      headers: Object.fromEntries(response.headers.entries()) };
  }

  /**
   * 负责人 2026-12-15 决定：仅限获分配普通成员读取当前显式负责跟进的交付联系人姓名与当前有效个人邮箱。
   * - 入口强制拒绝管理员与后台发信身份，并在方法内以 resolveMemberLeadAssignment 再次核实
   *   `!isAdmin && assigned && engagementIds.includes(engagementId)`，防止误用；
   * - 临时借用 `saas-event-consumer`（含 acquisition:read、personal-data:read、acquisition:event:ack，
   *   并非只读角色），现签 60 秒令牌且不缓存、不出服务端，固定仅调用 GET /api/v1/leads/:leadId，
   *   绝不授予 admin/contact-discovery scope 或放开公司联系人全列表代理；
   * - 退出条件：引擎上线绑定线索与联系人的成员专用短时授权与窄接口后，替换并撤掉本方法对
   *   `saas-event-consumer` 的借用。
   */
  async readAssignedLeadContacts(
    prisma: PrismaService,
    tenant: Pick<TenantRequestContext, 'userId' | 'workspaceId' | 'role'> &
      Pick<import('../outreach/outreach-consent.service.js').OutreachTenant, 'senderActor'>,
    target: { leadId: string; engagementId: string; buyerCompanyId?: string | null },
  ): Promise<EngineCallResult> {
    if (tenant.role !== 'member' || Boolean(tenant.senderActor)) {
      throw new Error('ASSIGNED_LEAD_MEMBER_ONLY');
    }
    const leadId = followupUuid(target.leadId);
    const engagementId = followupUuid(target.engagementId);
    const buyerCompanyId = target.buyerCompanyId ? followupUuid(target.buyerCompanyId) : null;
    if (!leadId || !engagementId || (target.buyerCompanyId && !buyerCompanyId)) {
      throw new Error('ASSIGNED_LEAD_TARGET_INVALID');
    }
    const assignment = await prisma.withWorkspace(tenant.workspaceId, tx =>
      resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, {
        leadId,
        buyerCompanyId,
      }),
    );
    if (assignment.isAdmin || !assignment.assigned || !assignment.engagementIds.includes(engagementId)) {
      throw new Error('ASSIGNED_LEAD_OWNERSHIP_REQUIRED');
    }
    const token = await this.signer.mint({
      subjectId: tenant.userId,
      workspaceId: tenant.workspaceId,
      roles: ['saas-event-consumer'],
    });
    const url = new URL(`/api/v1/leads/${encodeURIComponent(leadId.toLowerCase())}`, this.config.ENGINE_ORIGIN);
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    const contentType = res.headers.get('content-type') ?? 'application/json';
    const headers = Object.fromEntries(res.headers.entries());
    if (contentType.includes('application/json')) {
      return { status: res.status, body: await res.json().catch(() => ({})), contentType, headers };
    }
    return { status: res.status, body: {}, contentType, headers };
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

  /**
   * 整文件流式上传透传（PUT .../content，≤200MB）：直接把可读流经字节上限闸门管道到引擎，
   * 不在 BFF 堆内存中整包缓冲。超限时立即中止上传流并抛出 UploadStreamTooLargeError（映射 413）。
   */
  async uploadStream(
    tenant: Pick<TenantRequestContext, 'userId' | 'workspaceId' | 'role'>,
    method: 'PUT' | 'POST',
    enginePath: string,
    inputStream: Readable,
    options: {
      query?: Record<string, string>;
      contentType?: string;
      contentLength?: string;
      maxBytes: number;
      headers?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<EngineCallResult> {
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

    let streamedBytes = 0;
    let exceeded = false;
    const limiter = new Transform({
      highWaterMark: 64 * 1024,
      transform(chunk: Buffer, _encoding, callback) {
        streamedBytes += chunk.byteLength;
        if (streamedBytes > options.maxBytes) {
          exceeded = true;
          const err = new UploadStreamTooLargeError(options.maxBytes);
          inputStream.pause();
          callback(err);
          return;
        }
        callback(null, chunk);
      },
    });

    const timeoutSignal = AbortSignal.timeout(options.timeoutMs ?? 600_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      'content-type': options.contentType ?? 'application/octet-stream',
      ...(options.contentLength ? { 'content-length': options.contentLength } : {}),
      ...(options.headers ?? {}),
    };

    const transport = url.protocol === 'https:' ? https : http;
    return new Promise<EngineCallResult>((resolve, reject) => {
      let settled = false;
      let earlyRejected = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      const stopForwarding = () => {
        inputStream.unpipe(limiter);
        limiter.unpipe(upstreamReq);
        inputStream.pause();
        if (!limiter.destroyed) limiter.destroy();
      };

      const upstreamReq = transport.request(
        url,
        { method, headers, signal },
        (res) => {
          const status = res.statusCode ?? 502;
          const reqSocket = upstreamReq.socket;
          if (status >= 400) {
            earlyRejected = true;
            stopForwarding();
          }
          const chunks: Buffer[] = [];
          let totalRespBytes = 0;
          const MAX_RESP_BYTES = 16 * 1024 * 1024;
          res.on('data', (chunk: Buffer) => {
            totalRespBytes += chunk.byteLength;
            if (totalRespBytes <= MAX_RESP_BYTES) {
              chunks.push(chunk);
            }
          });
          res.on('end', () => {
            const rawBuf = Buffer.concat(chunks, Math.min(totalRespBytes, MAX_RESP_BYTES));
            const respHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') respHeaders[k] = v;
              else if (Array.isArray(v)) respHeaders[k] = v.join(', ');
            }
            const contentType = respHeaders['content-type'] ?? 'application/json';
            let payload: unknown = rawBuf;
            if (contentType.includes('application/json')) {
              try {
                payload = rawBuf.byteLength > 0 ? JSON.parse(rawBuf.toString('utf8')) : {};
              } catch {
                payload = {};
              }
            }
            const finish = () => done(() => resolve({ status, body: payload, contentType, headers: respHeaders }));
            if (earlyRejected) {
              if (reqSocket && !reqSocket.destroyed) {
                const timer = setTimeout(finish, 50);
                timer.unref();
                reqSocket.once('close', () => {
                  clearTimeout(timer);
                  setImmediate(finish);
                });
                if (typeof (reqSocket as { resetAndDestroy?: () => void }).resetAndDestroy === 'function') {
                  (reqSocket as { resetAndDestroy: () => void }).resetAndDestroy();
                } else {
                  reqSocket.destroy();
                }
                if (!upstreamReq.destroyed) upstreamReq.destroy();
                return;
              }
              if (!upstreamReq.destroyed) upstreamReq.destroy();
            }
            finish();
          });
          res.on('error', (err) => {
            done(() => reject(exceeded ? new UploadStreamTooLargeError(options.maxBytes) : err));
          });
        },
      );

      upstreamReq.on('error', (err) => {
        if (earlyRejected) return;
        if (!limiter.destroyed) limiter.destroy();
        done(() => reject(exceeded ? new UploadStreamTooLargeError(options.maxBytes) : err));
      });
      limiter.on('error', (err) => {
        if (earlyRejected) return;
        upstreamReq.destroy();
        done(() => reject(exceeded ? new UploadStreamTooLargeError(options.maxBytes) : err));
      });
      inputStream.on('error', (err) => {
        if (earlyRejected) return;
        if (!limiter.destroyed) limiter.destroy(err);
        upstreamReq.destroy(err);
        done(() => reject(exceeded ? new UploadStreamTooLargeError(options.maxBytes) : err));
      });

      inputStream.pipe(limiter).pipe(upstreamReq);
    });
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
  clientException(status: number, engineBody: unknown, headers?: Headers | Record<string, string>, previewPlan?: string): HttpException {
    const body = engineBody as {
      error?: { code?: unknown; causeCode?: unknown; details?: unknown };
      requestId?: unknown;
      traceId?: unknown;
      meta?: { requestId?: unknown; traceId?: unknown };
    } | null;
    const engineCode = publicErrorCode(body?.error?.code);
    // v1 draft generation uses a closed error.code enum. Only a matching
    // 422 pair can refine the user guidance. Keep the wire code in meta.
    const cause = status === 422 ? publicErrorCode(body?.error?.causeCode) : undefined;
    const draftCause = (engineCode === 'OUTREACH_DRAFT_LEAD_NOT_ACCEPTED' && cause === 'BUYER_NOT_ELIGIBLE')
      || (engineCode === 'OUTREACH_DRAFT_UNGROUNDED' && cause === 'OUTREACH_DRAFT_PRODUCT_EVIDENCE_MISSING');
    const code = status === 401
      ? 'UPSTREAM_AUTH_REJECTED'
      : draftCause ? cause : engineCode ?? (status === 403 ? 'SCOPE_REQUIRED' : 'UNKNOWN');
    const getHeader = (name: string) => headers instanceof Headers ? headers.get(name) : headers?.[name];
    const requestId = publicRequestId(getHeader('x-request-id'))
      ?? publicRequestId(body?.meta?.requestId) ?? publicRequestId(body?.requestId);
    const traceId = publicRequestId(getHeader('x-trace-id'))
      ?? publicRequestId(body?.meta?.traceId) ?? publicRequestId(body?.traceId);
    const details = publicScopeDetails(status, code, body?.error?.details, previewPlan);
    return new HttpException({
      error: { code, ...(details ? { details } : {}) },
      meta: { engineCode, requestId, traceId, upstreamStatus: status },
    }, status === 401 ? 502 : status);
  }
}
