import type { components } from '@gain-saas/engine-client';
import { confirmationResponse } from '../shared/http-error.js';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { type CanActivate, type ExecutionContext, ForbiddenException, HttpException, Inject, Injectable, Logger, Module, Optional, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { PrismaService } from '../shared/prisma.service.js';
import { FollowupEngagementsController } from '../followup/engagements.controller.js';
import { MemberContactsController } from '../followup/member-contacts.controller.js';
import { applyMemberLeadPackageAccess } from '../followup/member-lead-access.js';
import { attachRegistry } from './registry-reference.js';
import { withQualifiedDelivery } from './qualified-delivery.js';
import { DiscoveryContactAuthorityController } from './discovery-contact-authority.controller.js';
import { canStopTaskRun } from './discovery-execution-authority.js';
import { executeStandalone } from './discovery-standalone.js';
import { DiscoveryDispatchService } from './discovery-dispatch.service.js';
import { UUID } from './discovery-dispatch-state.js';
import { DiscoveryDispatchWorker } from './discovery-dispatch-worker.js';
import { DispatchSessionExpired, EngineHttp, UploadStreamTooLargeError } from './engine-http.js';
import { SELLER_DOCUMENT_MAX_BYTES } from './seller-document-upload.middleware.js';
import { OnboardingController } from './onboarding.controller.js';
import { AcquisitionTasksController } from './acquisition-tasks.controller.js';
import { BFF_ROUTES, PLATFORM_LAWFUL_BASIS, engineRequestBody, injectPlatformLawfulBasis, type BffRoute } from './routes.js';
import {
  parseVerticalPackListQuery,
  projectVerticalPacksResponse,
  validateQueryPlanVerticalPackBody,
} from './vertical-pack-contract.js';
import { AdminGuard } from '../tenant/admin.guard.js';
import { TenantGuard } from '../tenant/tenant.guard.js';
import { prepareEmployeeConfirmation } from '../tenant/employee-discovery-authority.js';
import { TenantModule } from '../tenant/tenant.module.js';
import { RealtimeEventsService } from '../tenant/realtime-events.service.js';
import { ServiceModule } from '../service/service.module.js';
import { APP_CONFIG, ConfigModule } from '../shared/config.module.js';
import { PiiCryptoModule } from '../shared/pii-crypto.module.js';
import { isManagedDiscoveryEnabled, isStrictDiscoveryWorkspace, type AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { ComplianceDeclarationService } from '../service/compliance-declaration.service.js';
import { canonicalizeSuppressionChannel, ENGINE_ERROR_COPY, type ClientErrorBody } from '@gain-saas/shared';
import { writeHttpError, writeHttpException } from '../shared/http-error.js';

/**
 * 动态 BFF 控制器:按路由表逐条注册到 Express。
 * 每条路由做的事只有三件(SD7 铁律 1):鉴权 → 透传(方法/路径/查询/体)→ 错误映射。
 * 变更类请求留审计(who/what,不含 body 全量,防个人数据进审计表——SD5)。
 */

function matchRoute(method: string, path: string): { route: BffRoute; params: Record<string, string> } | null {
  for (const route of BFF_ROUTES) {
    if (route.method !== method) continue;
    const saasParts = route.saasPath.split('/');
    const reqParts = path.split('/').filter(Boolean);
    if (saasParts.length !== reqParts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < saasParts.length; i += 1) {
      const seg = saasParts[i];
      if (seg.startsWith(':')) {
        // 坏的百分号编码(如 %zz)会抛 URIError,不处理会被外层当成 401
        let decoded = reqParts[i];
        try {
          decoded = decodeURIComponent(reqParts[i]);
        } catch {
          // 保留原文:引擎/校验层会按非法值拒绝
        }
        params[seg.slice(1)] = decoded;
      } else if (seg !== reqParts[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { route, params };
  }
  return null;
}

function fillParams(enginePath: string, params: Record<string, string>): string {
  return enginePath.replace(/:([A-Za-z]+)/g, (_, name: string) => encodeURIComponent(params[name] ?? ''));
}

// Only the BFF sees the per-read request ID. Build this response from the engine's
// declared fields so upstream metadata can neither supply a proof nor echo an address.
function checkedEmailResponse(body: unknown, email: string, workspaceId: string, requestId?: string) {
  if (!body || typeof body !== 'object' || 'error' in body || !('data' in body)) return;
  const data = body.data;
  if (!data || typeof data !== 'object' || 'error' in data || !('results' in data)) return;
  const rows = data.results;
  if (!Array.isArray(rows) || rows.length !== 1 || rows[0]?.type !== 'email') return;
  const valueHash = createHash('sha256').update(email).digest('hex');
  if (rows[0].valueHash !== valueHash) return;
  const { type, suppressed, reasons, reason, actorId, suppressedAt, revocable, scope,
    targetSignalId, exactWorkspaceReasons, hasUnprovenWorkspaceParent } = rows[0];
  return {
    data: {
      results: [{ type, valueHash, suppressed, reasons, reason, actorId, suppressedAt, revocable, scope,
        targetSignalId, exactWorkspaceReasons, hasUnprovenWorkspaceParent }],
      ...(requestId ? { emailCheck: { verified: true, requestId, workspaceId, valueHash } } : {}),
    },
  };
}

@Injectable()
export class BffGuard implements CanActivate {
  constructor(private readonly tenantGuard: TenantGuard, private readonly adminGuard: AdminGuard) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const matched = matchRoute(req.method, req.path.replace(/^\/api\//, ''));
    const isVerticalPacksRoute = matched?.route.method === 'GET' && matched.route.enginePath === '/vertical-packs';
    if (isVerticalPacksRoute) {
      res.setHeader('Cache-Control', 'private, no-store');
    }
    try {
      if (!(await this.tenantGuard.canActivate(ctx))) {
        if (isVerticalPacksRoute) throw new ForbiddenException({ error: { code: 'FORBIDDEN' } });
        return false;
      }
    } catch (error) {
      if (isVerticalPacksRoute && error instanceof UnauthorizedException) {
        throw new ForbiddenException({ error: { code: 'FORBIDDEN' } });
      }
      throw error;
    }
    // 软化注册引导硬门禁：不再因 onboardingCompleted=false 返回 409 ONBOARDING_INCOMPLETE；
    // 身份会话、工作空间 ACTIVE 与 admin RBAC 仍由 TenantGuard + AdminGuard 严格兜底。
    if (matched?.route.access === 'admin') {
      return this.adminGuard.canActivate(ctx);
    }
    return true;
  }
}

@Injectable()
export class BffHandler {
  private readonly logger = new Logger(BffHandler.name);

  constructor(
    private readonly engine: EngineHttp,
    private readonly audit: AuditService,
    private readonly compliance: ComplianceDeclarationService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    @Optional() private readonly realtime?: RealtimeEventsService,
  ) {}

  private logMarketCandidatePrepareFailure(route: BffRoute, status: number, error: ClientErrorBody | undefined): void {
    if (!error || route.enginePath !== '/companies/:companyId/market-candidate-generations') return;
    const { code } = error.error;
    this.logger.warn({
      path: route.enginePath,
      status,
      code: Object.hasOwn(ENGINE_ERROR_COPY, code) ? code : 'UNKNOWN',
    });
  }

  async handle(req: Request, res: Response): Promise<void> {
    const startedAt = new Date();
    const subPath = req.path.replace(/^\/api\//, '');
    const tenant = req.tenant!;
    // 2026-11-04 起取消租户数据处理声明：合法依据由平台统一注入（complianceInject 路由），
    // 这里只保留只读回看——平台引用 + 本工作空间留存的历史声明；写入入口已下线。
    if (subPath === 'settings/compliance' && (req.method === 'GET' || req.method === 'PUT')) {
      if (req.method === 'GET') {
        res.status(200).json({
          data: {
            platform: PLATFORM_LAWFUL_BASIS,
            declarations: await this.compliance.history(tenant.workspaceId),
          },
        });
        return;
      }
      writeHttpError(req, res, 410, { error: { code: 'COMPLIANCE_DECLARATION_RETIRED' } });
      return;
    }
    const matched = matchRoute(req.method, subPath);
    if (!matched) {
      writeHttpError(req, res, 404);
      return;
    }
    const { route, params } = matched;
    // 坏 query 编码时 new URL 会抛 TypeError → 裸 500;按 400 拒绝。
    let query: Record<string, string>;
    try {
      query = Object.fromEntries(new URL(req.originalUrl, 'http://x').searchParams.entries());
    } catch {
      writeHttpError(req, res, 400);
      return;
    }
    if (route.enginePath === '/query-plans/:planId/confirm' || route.enginePath === '/query-plans/:planId/execute') {
      // Never downgrade a confirmation-bound request when legacy normalization strips fields.
      const markers = ['resumeRunId', 'confirmationAttemptId', 'confirmationId', 'seenScopeDigest', 'action'];
      if (markers.some(key => Object.hasOwn(req.body ?? {}, key) || Object.hasOwn(query, key))) {
        return void writeHttpError(req, res, 400);
      }
      if (isStrictDiscoveryWorkspace(this.config, tenant.workspaceId)) {
        return void writeHttpError(req, res, 409, { error: { code: 'CONFIRMATION_REQUIRED' } });
      }
      if (route.enginePath === '/query-plans/:planId/execute' && (!UUID.test(params.planId) || Object.keys(query).length)) {
        return void writeHttpError(req, res, 400);
      }
    }
    if (route.confirmation) {
      if (!isManagedDiscoveryEnabled(this.config, tenant.workspaceId)) {
        return void writeHttpError(req, res, 404);
      }
      const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
      if (!Object.values(params).every(v => uuid.test(v)) || Object.keys(query).length) {
        return void writeHttpError(req, res, 400);
      }
      if (route.method === 'POST') {
        const b = req.body;
        if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length !== 4 ||
          !['confirm', 'reconfirm'].includes(b.action) || !Number.isInteger(b.expectedVersion) ||
          b.expectedVersion < 1 || b.expectedVersion > 2147483646 ||
          typeof b.seenScopeDigest !== 'string' || !/^[0-9a-f]{64}$/.test(b.seenScopeDigest) ||
          typeof b.confirmationAttemptId !== 'string' || !uuid.test(b.confirmationAttemptId)) {
          return void writeHttpError(req, res, 400);
        }
      }
    }
    const isVerticalPackList = route.method === 'GET' && route.enginePath === '/vertical-packs';
    const isCreateQueryPlan = route.method === 'POST' && route.enginePath === '/icps/:icpId/query-plans';

    if (isVerticalPackList) {
      res.setHeader('Cache-Control', 'private, no-store');
      try {
        query = parseVerticalPackListQuery(query, tenant, req.get('x-workspace-id'));
      } catch (error) {
        writeHttpException(req, res, error);
        return;
      }
    }

    const binaryBody = route.binary ? (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)) : undefined;
    let body = ['POST', 'PATCH'].includes(req.method) && !route.binary && req.body ? req.body : undefined;
    // 联系人三路由的合法依据由平台统一注入（请求显式携带时不覆盖；2026-11-04 取消租户声明）。
    if (route.complianceInject && req.method === 'POST') {
      body = injectPlatformLawfulBasis(body);
    }
    // 引擎镜像升级前，discover attemptId 既不能进转发体。
    // 单一能力语义（2026-11-04）：两个开关只要有一个打开，就视为引擎镜像支持 attemptId；
    // 未升级的旧镜像默认两者都关，派发前从转发体里剥离。
    const attemptPassthroughEnabled =
      this.config.ENGINE_DISCOVER_ATTEMPT_ID_ENABLED || this.config.ENGINE_RETRY_ATTEMPT_ID_ENABLED;
    const requestOptions = {
      historicalReplay: route.enginePath === '/query-plans/:planId/execute',
      discoverAttemptId: attemptPassthroughEnabled,
      writeAttemptId: attemptPassthroughEnabled,
      manufacturerNetwork: this.config.ENGINE_MANUFACTURER_NETWORK_ENABLED,
    };
    let forwardBody: unknown;
    try {
      if (isCreateQueryPlan) {
        body = validateQueryPlanVerticalPackBody(body, tenant, {
          queryWorkspaceId: query.workspaceId,
          headerWorkspaceId: req.get('x-workspace-id'),
        });
        if ('workspaceId' in query) {
          const { workspaceId: _stripped, ...restQuery } = query;
          query = restQuery;
        }
      }
      forwardBody = engineRequestBody(route, body, requestOptions);
    } catch (error) {
      if (error instanceof HttpException) {
        writeHttpException(req, res, error);
        return;
      }
      if (!(error instanceof Error)) throw error;
      if (error.message === 'ICP_FEEDBACK_REJECTION_ONLY') {
        writeHttpError(req, res, 400);
        return;
      }
      if (error.message === 'DELIVERY_TARGET_INVALID') return void writeHttpError(req, res, 400);
      if (!['MANUFACTURER_NETWORK_REVISION_INVALID', 'MANUFACTURER_NETWORK_NOT_AVAILABLE'].includes(error.message)) throw error;
      writeHttpError(req, res, 400, { error: { code: error.message } });
      return;
    }
    const headers: Record<string, string> = {};
    const idempotencyKey = req.get('idempotency-key');
    if (!route.confirmation && idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    if (isVerticalPackList) headers['x-workspace-id'] = tenant.workspaceId;

    const channelCheck = route.enginePath === '/outreach/dnc/workspace/check-channels';
    const checkId = channelCheck ? req.get('X-DNC-Email-Check-Id') : undefined;
    const single = channelCheck && Array.isArray(body?.channels) && body.channels.length === 1
      ? body.channels[0] : undefined;
    const email = single?.type === 'email' ? canonicalizeSuppressionChannel('email', single.value) : null;
    if (checkId !== undefined && (!email || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(checkId))) {
      return void writeHttpError(req, res, 400);
    }
    if (single?.type === 'email') {
      res.setHeader('Cache-Control', 'no-store');
      if (!email) return void writeHttpError(req, res, 400);
      if ((checkId || body.workspaceId !== undefined) &&
          (typeof body.workspaceId !== 'string' || body.workspaceId.toLowerCase() !== tenant.workspaceId.toLowerCase())) {
        return void writeHttpError(req, res, 403);
      }
    }

    if (route.streamUpload) {
      const abortController = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      res.on?.('close', onResClose);
      try {
        const result = await this.engine.uploadStream(
          tenant,
          route.method === 'POST' ? 'POST' : 'PUT',
          fillParams(route.enginePath, params),
          req,
          {
            query,
            contentType: req.get('content-type') ?? undefined,
            contentLength: req.get('content-length') ?? undefined,
            maxBytes: SELLER_DOCUMENT_MAX_BYTES,
            headers,
            timeoutMs: route.timeoutMs,
            signal: abortController.signal,
          },
        );
        if (result.status >= 400) {
          res.setHeader('Connection', 'close');
          writeHttpException(req, res, this.engine.clientException(result.status, result.body, result.headers));
          return;
        }
        void this.audit.record({
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action: 'bff.request',
          target: route.saasPath,
          detail: { method: req.method, workspaceId: tenant.workspaceId },
        });
        this.publishRealtimeMutation(tenant.workspaceId, route.saasPath, matched.params);
        res.status(result.status).json(result.body);
      } catch (err) {
        if (err instanceof UploadStreamTooLargeError) {
          res.setHeader('Connection', 'close');
          writeHttpError(req, res, 413, { error: { code: 'PAYLOAD_TOO_LARGE' } });
          return;
        }
        writeHttpError(req, res, 502);
      } finally {
        res.removeListener?.('close', onResClose);
      }
      return;
    }

    if (route.stream) {
      const abortController = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      res.on?.('close', onResClose);
      try {
        const result = await this.engine.openStream(tenant, route.method, fillParams(route.enginePath, params), {
          query,
          headers,
          timeoutMs: route.timeoutMs,
          signal: abortController.signal,
        });
        if (result.status >= 400) {
          writeHttpException(req, res, this.engine.clientException(result.status, result.errorBody, result.headers));
          return;
        }
        res.status(result.status);
        res.setHeader(
          'Content-Type',
          result.headers.get('content-type') ?? result.contentType ?? 'application/octet-stream',
        );
        const disposition = result.headers.get('content-disposition');
        if (disposition) res.setHeader('Content-Disposition', disposition);
        const contentLength = result.headers.get('content-length');
        if (contentLength) res.setHeader('Content-Length', contentLength);
        const etag = result.headers.get('etag');
        if (etag) res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', result.headers.get('cache-control') ?? 'no-store');
        res.setHeader('X-Content-Type-Options', result.headers.get('x-content-type-options') ?? 'nosniff');
        if (!result.bodyStream) {
          res.end();
          return;
        }
        const nodeStream = Readable.fromWeb(result.bodyStream as unknown as NodeWebReadableStream);
        try {
          await pipeline(nodeStream, res);
        } catch (streamErr) {
          nodeStream.destroy();
          abortController.abort();
          if (res.headersSent) {
            if (!res.destroyed) res.destroy?.(streamErr instanceof Error ? streamErr : undefined);
            return;
          }
          throw streamErr;
        }
      } catch (err) {
        if (res.headersSent) {
          abortController.abort();
          if (!res.destroyed) res.destroy?.(err instanceof Error ? err : undefined);
          return;
        }
        writeHttpError(req, res, 502);
      } finally {
        res.removeListener?.('close', onResClose);
      }
      return;
    }
    try {
      if (route.enginePath === '/discovery-runs/:runId/cancel') {
        const allowed = await this.prisma.withWorkspace(tenant.workspaceId, tx =>
          canStopTaskRun(tx, tenant.workspaceId, tenant.userId, params.runId,
            isStrictDiscoveryWorkspace(this.config, tenant.workspaceId)));
        if (!allowed) return void writeHttpError(req, res, 403);
      }
      const standalone = route.enginePath === '/query-plans/:planId/execute';
      // The four client fields were validated above. Only the server may attach
      // the original evidence reference, and only to the managed confirmation.
      const proof = route.confirmation && route.method === 'POST'
        ? await prepareEmployeeConfirmation(this.prisma, tenant, params.planId, body, startedAt)
        : undefined;
      if (proof?.kind === 'send') {
        const { action, expectedVersion, seenScopeDigest, confirmationAttemptId } = body;
        forwardBody = { action, expectedVersion, seenScopeDigest, confirmationAttemptId,
          employeeEvidenceRef: proof.reference } satisfies components['schemas']['ConfirmScopeDto'];
      }
      const send = (sessionDeadline?: number) => this.engine.call(tenant, route.method, fillParams(route.enginePath, params), {
        sessionDeadline,
        ...(proof?.kind === 'send' && { beforeSend: async () => {
          const current = await prepareEmployeeConfirmation(this.prisma, tenant, params.planId, body, startedAt, proof.reference);
          if (current.kind !== 'send') throw new ForbiddenException();
          return current.deadline;
        } }),
        ...(standalone || route.confirmation || email || isVerticalPackList ? { redirect: 'error' as const } : {}),
        ...(isVerticalPackList ? { cache: 'no-store' as const } : {}),
        query,
        ...(route.binary
          ? { binaryBody, binaryContentType: req.get('content-type') ?? undefined }
          : { body: forwardBody }),
        headers,
        timeoutMs: route.timeoutMs,
      });
      // A new login may recover an old receipt, never finish issuing a
      // confirmation whose original permission has expired.
      const result = proof?.kind === 'read'
        ? await this.engine.call(tenant, 'GET',
          `/query-plans/${params.planId}/confirmation-attempts/${body.confirmationAttemptId}`,
          { redirect: 'error', cache: 'no-store', timeoutMs: route.timeoutMs })
        : standalone
          ? await executeStandalone(this.prisma, tenant, params.planId, body ?? {}, send)
          : await send(proof?.deadline);
      if (route.confirmation && result.status < 400 && result.status !== 200) return void writeHttpError(req, res, 502);
      if (result.status >= 400) {
        const preview = route.confirmation && route.saasPath.endsWith('/confirmation-preview') ? params.planId : undefined;
        const error = writeHttpException(req, res, this.engine.clientException(result.status, result.body, result.headers, preview));
        this.logMarketCandidatePrepareFailure(route, result.status, error);
        return;
      }
      const checked = email && result.status === 200
        ? checkedEmailResponse(result.body, email, tenant.workspaceId, checkId) : undefined;
      if (email && !checked) return void writeHttpError(req, res, 502);
      const confirmation = route.confirmation
        ? confirmationResponse(result.body, params.planId, route.method === 'POST' ? body.confirmationAttemptId : params.attemptId)
        : undefined;
      if (route.confirmation && (!confirmation || (route.method === 'POST' && (
        !('expectedVersion' in confirmation.data) || confirmation.data.expectedVersion !== body.expectedVersion ||
        confirmation.data.seenScopeDigest !== body.seenScopeDigest)))) {
        return void writeHttpError(req, res, 502);
      }
      if (proof?.kind !== 'read' && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method)) {
        void this.audit.record({
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action: 'bff.request',
          target: route.saasPath,
          detail: { method: req.method, workspaceId: tenant.workspaceId },
        });
        this.publishRealtimeMutation(tenant.workspaceId, route.saasPath, matched.params);
      }
      if (confirmation) {
        res.status(200).json(confirmation);
        return;
      }
      if (checked) {
        res.status(200).json(checked);
        return;
      }
      if (isVerticalPackList) {
        const mediaType = result.contentType?.split(';', 1)[0].trim().toLowerCase();
        if (result.status !== 200 || mediaType !== 'application/json') return void writeHttpError(req, res, 502);
        const projected = projectVerticalPacksResponse(result.body, tenant.workspaceId);
        if (!projected) return void writeHttpError(req, res, 502);
        res.status(200).json(projected);
        return;
      }
      // EngineHttp 对非 JSON(如 CSV/二进制)返回原始 Buffer + contentType;
      // 直接 json() 会把 Buffer 序列化成 {type:"Buffer",data:[…]} 的垃圾响应。
      const contentType = result.contentType ?? 'application/json; charset=utf-8';
      if (Buffer.isBuffer(result.body) && !contentType.includes('json')) {
        for (const headerName of [
          'content-disposition',
          'cache-control',
          'x-report-id',
          'x-report-week',
          'x-report-rows',
          'x-report-withheld-rights',
          'x-report-withheld-sanctions',
          'x-report-withheld-quarantined',
        ]) {
          const value = result.headers?.[headerName];
          if (value) res.setHeader(headerName, value);
        }
        res.status(result.status).type(contentType).send(result.body);
        return;
      }
      const response = route.saasPath === 'leads/:leadId/package'
        ? await applyMemberLeadPackageAccess(
            this.prisma,
            tenant,
            params.leadId,
            attachRegistry(await withQualifiedDelivery(this.prisma, tenant.workspaceId, params.leadId, result.body), params.leadId),
          )
        : result.body;
      res.status(result.status).json(response);
    } catch (cause) {
      if (route.confirmation && cause instanceof DispatchSessionExpired) return void writeHttpError(req, res, 403);
      if (cause instanceof HttpException) return void writeHttpException(req, res, cause);
      const error = writeHttpError(req, res, 502);
      this.logMarketCandidatePrepareFailure(route, 502, error);
    }
  }

  private publishRealtimeMutation(
    workspaceId: string,
    saasPath: string,
    params: Record<string, string>,
  ): void {
    if (!this.realtime || saasPath.endsWith('/preview')) return;
    if (saasPath.includes('seller-documents')) {
      this.realtime.publish(
        workspaceId,
        'document.status',
        { companyId: params.companyId, documentId: params.documentId, path: saasPath },
        { coalesceKey: `doc:${params.companyId ?? ''}:${params.documentId ?? ''}` },
      );
      return;
    }
    if (saasPath.includes('query-plans') || saasPath.includes('discovery-runs')) {
      this.realtime.publish(
        workspaceId,
        'discovery.progress',
        { planId: params.planId, runId: params.runId, path: saasPath },
        { coalesceKey: `discovery:${params.planId ?? params.runId ?? saasPath}` },
      );
      return;
    }
    if (
      saasPath.includes('understanding') ||
      saasPath.includes('discover-contacts') ||
      saasPath.includes('guess-emails') ||
      saasPath.includes('contact-points') ||
      saasPath.includes('claims') ||
      saasPath.includes('leads/')
    ) {
      this.realtime.publish(
        workspaceId,
        'enrichment.ready',
        { companyId: params.companyId, leadId: params.leadId, path: saasPath },
        { coalesceKey: `enrich:${params.companyId ?? params.leadId ?? saasPath}` },
      );
    }
  }
}

/**
 * Express 级注册(在 main.ts 中调用,位于 cookieParser 之后、SPA 静态之前):
 * - /api/auth、/api/members、/api/audit、/api/channels 由 Nest 控制器处理,跳过;
 * - 其余 /api/* 进 BFF(守卫 + 路由表);路由表之外 404;
 * - /health、/ops、/.well-known 不受影响。
 */
export function registerBffMiddleware(
  express: { use: (fn: (req: Request, res: Response, next: () => void) => void) => void },
  handler: BffHandler,
  guard: BffGuard,
): void {
  express.use(async (req: Request, res: Response, next: () => void) => {
    if (req.path.startsWith('/api/') && matchRoute(req.method, req.path.slice(5))?.route.confirmation) {
      res.setHeader('Cache-Control', 'no-store');
      delete req.headers['if-none-match'];
      delete req.headers['if-modified-since'];
    }
    if (
      (req.method === 'GET' && req.path === '/api/communication/capabilities') ||
      /^\/api\/purchases(?:\/actions|\/quotes(?:\/.*)?)?\/?$/.test(req.path) ||
      ((req.method === 'GET' || req.method === 'POST') && /^\/api\/purchase-handovers\/?$/.test(req.path)) ||
      /^\/api\/purchase-forms\/?$/.test(req.path) ||
      /^\/api\/companies\/[^/]+\/content-evidence\/?$/.test(req.path) ||
      req.path === '/api/followup' ||
      req.path.startsWith('/api/followup/') ||
      req.path === '/api/contact-avatars' ||
      req.path.startsWith('/api/contact-avatars/') ||
      req.path === '/api/channels' ||
      req.path.startsWith('/api/channels/')
    ) {
      next();
      return;
    }
    const registeredWorkspacePreference = req.path.startsWith('/api/outreach/dnc/workspace/') &&
      matchRoute(req.method, req.path.slice('/api/'.length)) !== null;
    const localOutreach = req.path.startsWith('/api/outreach') && !registeredWorkspacePreference;
    if (!req.path.startsWith('/api/') || /^\/api\/employees(?:\/|$)/.test(req.path) || req.path.startsWith('/api/auth') || req.path.startsWith('/api/members') || req.path.startsWith('/api/ops') || req.path.startsWith('/api/audit') || req.path.startsWith('/api/runs') || req.path.startsWith('/api/notifications') || req.path.startsWith('/api/v1/events') || req.path.startsWith('/api/workspace') || req.path.startsWith('/api/onboarding') || req.path.startsWith('/api/tasks') || req.path.startsWith('/api/campaigns') || req.path.startsWith('/api/qgos') || req.path.startsWith('/api/saos') || localOutreach || req.path.startsWith('/api/public/outreach') || req.path.startsWith('/api/public/cooperation-intents') || req.path.startsWith('/api/internal/')) {
      next();
      return;
    }
    if (req.method === 'POST' && /^\/api\/query-plans\/[^/]+\/execute\/?$/.test(req.path.replace(/\/{2,}/g, '/'))) {
      res.once('finish', () => Logger.log(JSON.stringify({
        metric: 'discovery.generic_execute', count: 1, date: new Date().toISOString().slice(0, 10),
        caller: req.tenant?.role ?? 'unauthenticated', status: res.statusCode,
      }), 'BffUsage'));
    }
    try {
      const canActivate = await guard.canActivate(
        { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }) } as unknown as ExecutionContext,
      );
      if (!canActivate) throw new ForbiddenException();
      await handler.handle(req, res);
    } catch (error) {
      writeHttpException(req, res, error);
    }
  });
}

@Module({
  imports: [ConfigModule, PiiCryptoModule, TenantModule, ServiceModule],
  controllers: [OnboardingController, AcquisitionTasksController, DiscoveryContactAuthorityController, FollowupEngagementsController, MemberContactsController],
  providers: [
    EngineHttp,
    DiscoveryDispatchService, DiscoveryDispatchWorker,
    BffHandler,
    BffGuard,
    ComplianceDeclarationService,
  ],
  exports: [DiscoveryDispatchWorker, EngineHttp, BffHandler, BffGuard],
})
export class BffModule {}
