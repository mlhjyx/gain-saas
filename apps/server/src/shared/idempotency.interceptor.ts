import {
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { RESPONSE_PASSTHROUGH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import type { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service.js';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { Observable, defer, filter, finalize, from, lastValueFrom } from 'rxjs';
import {
  IDEMPOTENCY_KEY_PATTERN,
  IdempotencyService,
} from './idempotency.service.js';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const OWNS_REQUEST_IDEMPOTENCY = Symbol('OWNS_REQUEST_IDEMPOTENCY');

export const OwnsRequestIdempotency = () => SetMetadata(OWNS_REQUEST_IDEMPOTENCY, true);

const IDEMPOTENCY_PER_ACTOR = Symbol('IDEMPOTENCY_PER_ACTOR');
export const IdempotencyPerActor = () => SetMetadata(IDEMPOTENCY_PER_ACTOR, true);

const CHECK_STORED_RESPONSE = Symbol('CHECK_STORED_RESPONSE');
export type StoredResponseCheck = (tx: Prisma.TransactionClient, req: Request, body: unknown) => Promise<void>;

// A key identifies a previous operation. Resource access can change during its lifetime.
export const CheckStoredResponse = (check: StoredResponseCheck) => SetMetadata(CHECK_STORED_RESPONSE, check);

function requestInProgress(): ConflictException {
  return new ConflictException({
    error: { code: 'IDEMPOTENCY_IN_PROGRESS', message: '请求正在处理，请稍后用同一键重试' },
  });
}

const ABANDONED = Symbol('ABANDONED');

function rejectStoredFailure(status: number, response: unknown): void {
  if (status < 400) return;
  // 旧版引导建档曾把上游错误写入幂等记录。重放时也要通过统一的错误出口。
  const body = response && typeof response === 'object' ? response : {};
  throw new HttpException(body, status);
}

/**
 * BFF 幂等拦截器（P5b-05）：请求带 `Idempotency-Key` 时
 *  - 首次：先占位再执行，成功后存下 (status, body)；
 *  - 并发：占位期间返回 409 `IDEMPOTENCY_IN_PROGRESS`；
 *  - 重放：直接返回首次的 (status, body)，不重复执行副作用；
 *  - 同键不同请求体：409 `IDEMPOTENCY_KEY_REUSED`。
 *
 * 只对租户域（`req.tenant` 存在）的变更方法生效；未带键的请求完全不受影响。
 * 路径 scope 用「方法 + 路由模板」而非原始 URL，避免 query 干扰重放匹配。
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);

  constructor(private readonly idempotency: IdempotencyService, private readonly reflector: Reflector,
    private readonly prisma: PrismaService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const handler = context.getHandler();
    // Route-owned ledgers perform their own transaction and identity checks on every replay.
    if (this.reflector.get<boolean>(OWNS_REQUEST_IDEMPOTENCY, handler)) return next.handle();
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const method = req.method.toUpperCase();
    if (!MUTATING.has(method)) return next.handle();

    const header = req.headers['idempotency-key'];
    const key = Array.isArray(header) ? header[0] : header;
    if (!key || res.headersSent) return next.handle();

    // Nest stores parameter metadata under the controller constructor and method name.
    const controller = context.getClass();
    const routeArgs = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, handler.name) ?? {};
    if (Object.keys(routeArgs).some(arg => arg.startsWith(`${RouteParamtypes.RESPONSE}:`)) &&
        !Reflect.getMetadata(RESPONSE_PASSTHROUGH_METADATA, controller, handler.name)) {
      return next.handle();
    }

    if (!IDEMPOTENCY_KEY_PATTERN.test(key)) {
      throw new BadRequestException({
        error: {
          code: 'IDEMPOTENCY_KEY_INVALID',
          message: 'Idempotency-Key 必须是 8–128 位的字母/数字/._:-',
        },
      });
    }
    const tenant = req.tenant;
    if (!tenant) return next.handle();

    const routePath =
      (req.route?.path as string | undefined) ??
      req.originalUrl.split('?')[0] ??
      req.path;
    // scope 必须含真实路径参数:按路由模板聚合时,同一 key + 同空体会把资源 A 的
    // 响应重放给资源 B(B 永远不会执行)。req.params 在拦截器阶段已由控制器路由填充。
    const params = (req as Request & { params?: Record<string, string> }).params ?? {};
    const paramSuffix = Object.keys(params).sort().map((k) => `/${params[k]}`).join('');
    const actorScoped = this.reflector.get<boolean>(IDEMPOTENCY_PER_ACTOR, handler) ||
      /^\/api\/tasks\/[^/]+\/runs(?:\/[^/]+\/resume)?\/?$/.test(req.path.replace(/\/{2,}/g, '/'));
    const actor = actorScoped ? '/' + tenant.userId : '';
    const scope = `${method} ${req.baseUrl ?? ''}${routePath}${paramSuffix}${actor}`;
    const requestHash = this.idempotency.requestHash(req.body);
    const workspaceId = tenant.workspaceId;

    const check = this.reflector.get<StoredResponseCheck>(CHECK_STORED_RESPONSE, handler);
    const checkResponse = async (body: unknown) => {
      if (check) {
        await this.prisma.withWorkspace(workspaceId, tx => check(tx, req, body),
          { isolationLevel: 'RepeatableRead' });
      }
    };

    return defer(() => {
      let unsubscribed = false;
      const run = async () => {
        const claim = await this.idempotency.claim({ workspaceId, scope, key }, requestHash);
        if (claim.kind === 'busy') throw requestInProgress();
        if (claim.kind === 'existing') {
          const { requestHash: storedHash, responseStatus, responseBody } = claim.record;
          if (storedHash !== requestHash) {
            throw new ConflictException({
              error: {
                code: 'IDEMPOTENCY_KEY_REUSED',
                message: '同一 Idempotency-Key 被用于不同的请求体；请为新请求生成新键',
              },
            });
          }
          if (responseStatus === 0) throw requestInProgress();
          rejectStoredFailure(responseStatus, responseBody);
          await checkResponse(responseBody);
          res.status(responseStatus);
          return responseBody;
        }

        let handlerSucceeded = false;
        try {
          if (unsubscribed || res.destroyed) return ABANDONED;
          // An HTTP disconnect cannot cancel a running Promise-based handler.
          // Settle its claim before any retry can enter, even when the client is gone.
          const body = (await lastValueFrom(next.handle())) ?? null;
          rejectStoredFailure(res.statusCode, body);
          handlerSucceeded = true;
          if (res.headersSent) return body;
          // Once the handler has succeeded, keep the lease if the receipt write fails.
          if (!await this.idempotency.complete(workspaceId, claim.id, res.statusCode, body)) throw requestInProgress();
          await checkResponse(body);
          return body;
        } finally {
          if (!handlerSucceeded) {
            await this.idempotency.release(workspaceId, claim.id).catch(() => {
              this.logger.warn('未能释放幂等请求占位，等待租约到期');
            });
          }
        }
      };
      return from(run()).pipe(
        filter(body => body !== ABANDONED),
        finalize(() => { unsubscribed = true; }),
      );
    });
  }
}
